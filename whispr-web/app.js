// Whispr web app: dictation with one-tap copy, meeting recording, transcription and summary.
// Everything runs in the browser. Keys, settings and history stay on the device
// (localStorage + IndexedDB); audio goes straight to the speech service the profile picked.

const PROVIDERS = {
  groq: {
    label: "Groq",
    base: "https://api.groq.com/openai/v1",
    sttModel: "whisper-large-v3-turbo",
    llmModel: "openai/gpt-oss-120b",
    keyHelp:
      'Get a free key at console.groq.com → API Keys. Add billing there for longer meetings (about $0.04 per hour of audio).',
  },
  openai: {
    label: "OpenAI",
    base: "https://api.openai.com/v1",
    sttModel: "gpt-4o-mini-transcribe",
    llmModel: "gpt-5-mini",
    keyHelp: "Create a key at platform.openai.com → API keys (pay as you go).",
  },
};

const DEFAULT_SUMMARY_STYLE =
  "A short overview, key decisions, action items with owner and due date when stated, open questions.";
const MAX_UPLOAD_BYTES = 24 * 1024 * 1024; // services cap a single upload at 25 MB
const MIC_RELEASE_MS = 2 * 60 * 1000; // keep the mic warm between dictations, then let it go
const LS_PROFILES = "whispr.profiles";
const LS_CURRENT = "whispr.currentProfile";

// ---------- small helpers ----------
const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2));
const fmtTime = (s) => {
  s = Math.max(0, Math.floor(s));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
};
const fmtDate = (ts) =>
  new Date(ts).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const escapeHtml = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

let toastTimer;
function toast(msg, ms = 2200) {
  const el = $("toast");
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), ms);
}

// ---------- profiles (localStorage) ----------
function loadProfiles() {
  try {
    const list = JSON.parse(localStorage.getItem(LS_PROFILES) || "[]");
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}
function saveProfiles(list) {
  localStorage.setItem(LS_PROFILES, JSON.stringify(list));
}
function newProfile(name) {
  return {
    id: uid(),
    name: name || "Me",
    provider: "groq",
    apiKey: "",
    language: "en",
    cleanup: true,
    vocab: "",
    summaryStyle: DEFAULT_SUMMARY_STYLE,
    sttModel: PROVIDERS.groq.sttModel,
    llmModel: PROVIDERS.groq.llmModel,
    chunkMinutes: 5,
    keepAudio: false,
  };
}
function currentProfile() {
  const list = loadProfiles();
  const id = localStorage.getItem(LS_CURRENT);
  return list.find((p) => p.id === id) || list[0];
}
function updateProfile(patch) {
  const list = loadProfiles();
  const p = currentProfile();
  const i = list.findIndex((x) => x.id === p.id);
  list[i] = { ...list[i], ...patch };
  saveProfiles(list);
  return list[i];
}
function ensureProfile() {
  let list = loadProfiles();
  if (!list.length) {
    const p = newProfile("Me");
    list = [p];
    saveProfiles(list);
    localStorage.setItem(LS_CURRENT, p.id);
  }
  if (!list.some((p) => p.id === localStorage.getItem(LS_CURRENT))) {
    localStorage.setItem(LS_CURRENT, list[0].id);
  }
}
function vocabList(p) {
  return (p.vocab || "")
    .split(/[\n,;]+/)
    .map((w) => w.trim())
    .filter(Boolean);
}

// ---------- IndexedDB (history + meeting audio) ----------
let dbPromise;
function db() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open("whispr", 1);
      req.onupgradeneeded = () => {
        const d = req.result;
        const items = d.createObjectStore("items", { keyPath: "id" });
        items.createIndex("profileId", "profileId");
        const audio = d.createObjectStore("audio", { keyPath: "id" });
        audio.createIndex("itemId", "itemId");
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}
async function tx(store, mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const t = d.transaction(store, mode);
    const s = t.objectStore(store);
    let result;
    Promise.resolve(fn(s)).then((r) => (result = r));
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}
const reqP = (r) => new Promise((res, rej) => ((r.onsuccess = () => res(r.result)), (r.onerror = () => rej(r.error))));
const putItem = (item) => tx("items", "readwrite", (s) => s.put(item));
const getItem = (id) => tx("items", "readonly", (s) => reqP(s.get(id)));
const deleteItemRow = (id) => tx("items", "readwrite", (s) => s.delete(id));
const listItems = (profileId) => tx("items", "readonly", (s) => reqP(s.index("profileId").getAll(profileId)));
const putAudio = (rec) => tx("audio", "readwrite", (s) => s.put(rec));
const audioFor = (itemId) => tx("audio", "readonly", (s) => reqP(s.index("itemId").getAll(itemId)));
async function deleteAudioFor(itemId) {
  const recs = await audioFor(itemId);
  if (recs.length) await tx("audio", "readwrite", (s) => recs.forEach((r) => s.delete(r.id)));
}
async function patchItem(id, patch) {
  const item = await getItem(id);
  if (!item) return null;
  Object.assign(item, patch, { updatedAt: Date.now() });
  await putItem(item);
  return item;
}

// ---------- speech + AI services ----------
function extFor(mime) {
  if (!mime) return "webm";
  if (mime.includes("mp4") || mime.includes("m4a") || mime.includes("aac")) return "m4a";
  if (mime.includes("mpeg") || mime.includes("mp3")) return "mp3";
  if (mime.includes("wav")) return "wav";
  if (mime.includes("ogg")) return "ogg";
  if (mime.includes("flac")) return "flac";
  return "webm";
}

async function apiError(res) {
  let detail = "";
  try {
    const j = await res.json();
    detail = j?.error?.message || j?.message || "";
  } catch {
    /* body not JSON */
  }
  if (res.status === 401) return new Error("The API key was refused. Check it in Settings.");
  if (res.status === 413) return new Error("That recording is too big for one upload.");
  if (res.status === 429) return new Error("The service is busy or your limit was reached. Try again in a minute.");
  if (res.status === 404 && /model/i.test(detail))
    return new Error(`Model not found. Pick another in Settings → Advanced. (${detail})`);
  return new Error(detail || `The service answered ${res.status}.`);
}

async function transcribe(blob, profile, { prompt = "", filename } = {}) {
  if (!profile.apiKey) throw new Error("Add your API key in Settings first.");
  const prov = PROVIDERS[profile.provider] || PROVIDERS.groq;
  const form = new FormData();
  form.append("file", blob, filename || `audio.${extFor(blob.type)}`);
  form.append("model", profile.sttModel || prov.sttModel);
  form.append("response_format", "json");
  if (profile.language) form.append("language", profile.language);
  if (prompt) form.append("prompt", prompt.slice(-800));
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    let res;
    try {
      res = await fetch(`${prov.base}/audio/transcriptions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${profile.apiKey}` },
        body: form,
      });
    } catch {
      lastErr = new Error("No connection to the speech service.");
      await sleep(1500 * (attempt + 1) ** 2);
      continue;
    }
    if (res.ok) {
      const j = await res.json();
      return (j.text || "").trim();
    }
    lastErr = await apiError(res);
    if (res.status !== 429 && res.status < 500) throw lastErr;
    await sleep(1500 * (attempt + 1) ** 2);
  }
  throw lastErr;
}

async function chat(profile, system, user) {
  if (!profile.apiKey) throw new Error("Add your API key in Settings first.");
  const prov = PROVIDERS[profile.provider] || PROVIDERS.groq;
  const model = profile.llmModel || prov.llmModel;
  const body = {
    model,
    messages: [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
  };
  if (/gpt-oss|^gpt-5|^o\d/.test(model)) body.reasoning_effort = "low";
  const res = await fetch(`${prov.base}/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${profile.apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw await apiError(res);
  const j = await res.json();
  return (j.choices?.[0]?.message?.content || "").trim();
}

function sttPrompt(profile, context = "") {
  const words = vocabList(profile);
  const parts = [];
  if (words.length) parts.push(words.join(", ") + ".");
  if (context) parts.push(context.slice(-400));
  return parts.join(" ");
}

// Whisper invents these on near-silence.
const SILENCE_HALLUCINATIONS = /^(thank you\.?|thanks for watching!?|you|\.|bye\.?|thank you for watching\.?)$/i;

async function cleanupText(profile, raw) {
  const words = vocabList(profile);
  const system =
    "You clean up dictated text. Fix punctuation, capitalization and obvious transcription mistakes, " +
    "remove filler words (um, uh, like, you know) and false starts, and apply spoken corrections " +
    '("no wait", "scratch that"). Keep the speaker\'s words, meaning and tone. Do not add content, ' +
    "do not answer questions in the text, and do not add quotes or commentary. If the speaker dictates a list, format it as a list. " +
    (words.length ? `Spell these terms exactly like this: ${words.join(", ")}. ` : "") +
    "Return only the cleaned text.";
  const out = await chat(profile, system, `<dictation>\n${raw}\n</dictation>`);
  return out.replace(/^<dictation>\s*|\s*<\/dictation>$/g, "").trim() || raw;
}

async function summarize(profile, transcript, { wantTitle }) {
  const words = vocabList(profile);
  const style = profile.summaryStyle || DEFAULT_SUMMARY_STYLE;
  const system =
    "You write clear, accurate meeting notes from a transcript. Use only what the transcript says; " +
    "never invent names, numbers or dates. The transcript has no speaker labels, so only name who said something when it's clear from the words. " +
    `Include: ${style} ` +
    "Write in Markdown with short headings (##) and bullet points. Skip any section that has nothing in it. " +
    (words.length ? `Spell these terms exactly: ${words.join(", ")}. ` : "") +
    (wantTitle ? "Start with one line 'TITLE: <a short meeting title, 3-7 words>' and then the notes. " : "") +
    "If the transcript is empty or only small talk, say so in one line.";

  const LIMIT = 90000; // characters per request; longer meetings are summarized in parts first
  let text = transcript;
  if (text.length > LIMIT) {
    const parts = [];
    for (let i = 0; i < text.length; i += LIMIT) parts.push(text.slice(i, i + LIMIT));
    const partial = [];
    for (let i = 0; i < parts.length; i++) {
      partial.push(
        await chat(
          profile,
          "Summarize this part of a longer meeting transcript as detailed bullet notes: topics, decisions, action items, numbers. Use only what it says.",
          parts[i],
        ),
      );
    }
    text = partial.map((p, i) => `Notes from part ${i + 1}:\n${p}`).join("\n\n");
  }
  const out = await chat(profile, system, `Transcript:\n"""\n${text}\n"""`);
  let title = "";
  let notes = out;
  const m = out.match(/^\s*TITLE:\s*(.+)\s*\n/i);
  if (m) {
    title = m[1].replace(/^["*#\s]+|["*\s]+$/g, "");
    notes = out.slice(m[0].length).trim();
  }
  return { title, notes };
}

// Tiny, safe Markdown renderer for summaries (headings, bullets, checkboxes, bold, italics).
function renderMarkdown(md) {
  const inline = (s) =>
    escapeHtml(s)
      .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
      .replace(/(^|[^*])\*(?!\s)(.+?)\*(?!\*)/g, "$1<em>$2</em>")
      .replace(/`(.+?)`/g, "<code>$1</code>");
  const out = [];
  let inList = false;
  for (const rawLine of md.split("\n")) {
    const line = rawLine.trimEnd();
    const h = line.match(/^(#{1,4})\s+(.*)$/);
    const li = line.match(/^\s*(?:[-*•]|\d+[.)])\s+(.*)$/);
    if (li) {
      if (!inList) out.push("<ul>"), (inList = true);
      const item = li[1].replace(/^\[( |x|X)\]\s*/, (_, c) => (c.trim() ? "☑ " : "☐ "));
      out.push(`<li>${inline(item)}</li>`);
      continue;
    }
    if (inList) out.push("</ul>"), (inList = false);
    if (h) out.push(`<h${h[1].length + 1}>${inline(h[2])}</h${h[1].length + 1}>`);
    else if (line.trim()) out.push(`<p>${inline(line)}</p>`);
  }
  if (inList) out.push("</ul>");
  return out.join("");
}

// ---------- microphone ----------
function pickMime() {
  const opts = ["audio/mp4", "audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus"];
  if (typeof MediaRecorder === "undefined") return "";
  return opts.find((t) => MediaRecorder.isTypeSupported?.(t)) || "";
}

let micStream = null;
let micReleaseTimer = null;
async function getMic() {
  clearTimeout(micReleaseTimer);
  if (micStream && micStream.getAudioTracks().some((t) => t.readyState === "live")) return micStream;
  if (!navigator.mediaDevices?.getUserMedia) throw new Error("This browser can't record audio.");
  micStream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
  return micStream;
}
function releaseMicSoon(ms = MIC_RELEASE_MS) {
  clearTimeout(micReleaseTimer);
  micReleaseTimer = setTimeout(releaseMicNow, ms);
}
function releaseMicNow() {
  clearTimeout(micReleaseTimer);
  micStream?.getTracks().forEach((t) => t.stop());
  micStream = null;
}
function micErrorText(e) {
  if (e?.name === "NotAllowedError")
    return "Microphone access is off. On iPhone: Settings → Safari (or the app) → Microphone → Allow.";
  if (e?.name === "NotFoundError") return "No microphone found.";
  return e?.message || "Couldn't start the microphone.";
}

let wakeLock = null;
async function keepAwake(on) {
  try {
    if (on && "wakeLock" in navigator) wakeLock = await navigator.wakeLock.request("screen");
    else if (!on && wakeLock) await wakeLock.release(), (wakeLock = null);
  } catch {
    /* not supported or refused: the hint tells people to keep the screen on */
  }
}

// ---------- navigation ----------
let currentView = "dictate";
function go(view) {
  if (view !== "detail") currentView = view;
  document.querySelectorAll(".view").forEach((v) => v.classList.toggle("active", v.id === `view-${view}`));
  document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t.dataset.goto === (view === "detail" ? "history" : view)));
  if (view === "history") renderHistory();
  if (view === "settings") renderSettings();
  if (view === "dictate") renderDictateHint();
  window.scrollTo(0, 0);
}
document.addEventListener("click", (e) => {
  const t = e.target.closest("[data-goto]");
  if (t) go(t.dataset.goto);
});

function renderHeader() {
  const p = currentProfile();
  $("profileName").textContent = p.name;
  $("profileInitial").textContent = (p.name || "?").trim().charAt(0).toUpperCase() || "?";
}
function renderDictateHint() {
  $("dictateSetupHint").classList.toggle("hidden", !!currentProfile().apiKey);
}

// ---------- dictation ----------
const dictation = { state: "idle", recorder: null, chunks: [], startedAt: 0, timer: null, append: false };

function setDictateUi(state, status) {
  dictation.state = state;
  const btn = $("dictateBtn");
  btn.classList.toggle("recording", state === "recording");
  btn.classList.toggle("busy", state === "busy");
  btn.setAttribute("aria-label", state === "recording" ? "Stop dictation" : "Start dictation");
  $("dictateStatus").textContent =
    status ?? (state === "recording" ? "Listening… tap to finish" : state === "busy" ? "Working…" : "Tap to dictate");
  $("dictateTimer").classList.toggle("hidden", state !== "recording");
}

async function startDictation() {
  const p = currentProfile();
  if (!p.apiKey) {
    toast("Add your API key first");
    go("settings");
    return;
  }
  if (meeting.active) {
    toast("A meeting is recording");
    return;
  }
  try {
    const stream = await getMic();
    const mime = pickMime();
    const rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
    dictation.chunks = [];
    dictation.recorder = rec;
    rec.ondataavailable = (e) => e.data?.size && dictation.chunks.push(e.data);
    rec.start(1000);
    dictation.startedAt = performance.now();
    $("dictateTimer").textContent = "0:00";
    dictation.timer = setInterval(() => {
      $("dictateTimer").textContent = fmtTime((performance.now() - dictation.startedAt) / 1000);
    }, 250);
    setDictateUi("recording");
    navigator.vibrate?.(15);
  } catch (e) {
    setDictateUi("idle", micErrorText(e));
  }
}

function stopRecorder(rec) {
  return new Promise((resolve) => {
    if (!rec || rec.state === "inactive") return resolve();
    rec.addEventListener("stop", () => resolve(), { once: true });
    rec.stop();
  });
}

// Called from the tap itself, so the clipboard write counts as a user gesture on iPhone.
function stopDictation() {
  clearInterval(dictation.timer);
  const seconds = (performance.now() - dictation.startedAt) / 1000;
  const rec = dictation.recorder;
  setDictateUi("busy", "Transcribing…");

  const work = (async () => {
    await stopRecorder(rec);
    releaseMicSoon();
    const blob = new Blob(dictation.chunks, { type: rec?.mimeType || dictation.chunks[0]?.type || "audio/webm" });
    if (seconds < 0.6 || blob.size < 1500) throw new Error("Too short. Hold on a moment longer.");
    const p = currentProfile();
    let raw = await transcribe(blob, p, { prompt: sttPrompt(p) });
    if (SILENCE_HALLUCINATIONS.test(raw) && seconds < 4) raw = "";
    if (!raw) throw new Error("Didn't catch any words.");
    let text = raw;
    if (p.cleanup) {
      setDictateUi("busy", "Cleaning up…");
      try {
        text = await cleanupText(p, raw);
      } catch (e) {
        console.warn("cleanup failed, using raw text", e);
      }
    }
    const existing = $("dictateText").value.trim();
    const full = dictation.append && existing ? `${existing} ${text}` : text;
    $("dictateText").value = full;
    await putItem({
      id: uid(),
      profileId: p.id,
      kind: "dictation",
      title: text.slice(0, 60),
      text,
      rawText: raw,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      durationSec: Math.round(seconds),
    });
    return full;
  })();

  let copied = false;
  if (window.ClipboardItem && navigator.clipboard?.write) {
    try {
      const item = new ClipboardItem({ "text/plain": work.then((t) => new Blob([t], { type: "text/plain" })) });
      navigator.clipboard.write([item]).then(
        () => (copied = true),
        () => {},
      );
    } catch {
      /* promise-valued ClipboardItem not supported: fall back below */
    }
  }

  work.then(
    async (full) => {
      await sleep(50);
      if (!copied) copied = await copyText(full, { quiet: true });
      setDictateUi("idle", copied ? "Copied. Paste it anywhere." : "Done. Tap Copy.");
      navigator.vibrate?.([10, 40, 10]);
    },
    (e) => setDictateUi("idle", e.message || "Something went wrong."),
  );
}

$("dictateBtn").addEventListener("click", () => {
  if (dictation.state === "idle") startDictation();
  else if (dictation.state === "recording") stopDictation();
});

async function copyText(text, { quiet = false } = {}) {
  try {
    await navigator.clipboard.writeText(text);
    if (!quiet) toast("Copied");
    return true;
  } catch {
    // Older fallback
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, text.length);
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch {
      ok = false;
    }
    ta.remove();
    if (!quiet) toast(ok ? "Copied" : "Couldn't copy. Select the text and copy it.");
    return ok;
  }
}
async function shareText(text, title) {
  if (navigator.share) {
    try {
      await navigator.share({ title, text });
      return;
    } catch (e) {
      if (e?.name === "AbortError") return;
    }
  }
  copyText(text);
}

$("copyBtn").addEventListener("click", () => {
  const t = $("dictateText").value;
  if (t.trim()) copyText(t);
});
$("shareBtn").addEventListener("click", () => {
  const t = $("dictateText").value;
  if (t.trim()) shareText(t, "Dictation");
});
$("clearBtn").addEventListener("click", () => {
  $("dictateText").value = "";
  setDictateUi("idle");
});
$("appendToggle").addEventListener("click", (e) => {
  dictation.append = !dictation.append;
  e.currentTarget.setAttribute("aria-pressed", String(dictation.append));
  e.currentTarget.textContent = `Add on: ${dictation.append ? "on" : "off"}`;
});

// ---------- meetings ----------
const meeting = {
  active: false,
  itemId: null,
  profile: null,
  recorder: null,
  chunkIndex: 0,
  pieces: [],
  chunkTimer: null,
  tickTimer: null,
  startedAt: 0,
  queue: [],
  running: false,
  texts: [],
  failed: new Set(),
  stopping: false,
};

function showMeetingPane(which) {
  $("meetingIdle").classList.toggle("hidden", which !== "idle");
  $("meetingLive").classList.toggle("hidden", which !== "live");
  $("meetingWorking").classList.toggle("hidden", which !== "working");
}
function setWorking(text, fraction) {
  $("meetingWorkingText").textContent = text;
  if (fraction != null) $("meetingProgress").style.width = `${Math.round(fraction * 100)}%`;
}
function updateQueueLabel() {
  const pending = meeting.queue.length + (meeting.running ? 1 : 0);
  $("meetingQueue").textContent = pending ? `transcribing ${pending} part${pending > 1 ? "s" : ""}…` : "";
}
function renderLiveText() {
  const box = $("meetingLiveText");
  const text = meeting.texts.filter(Boolean).join(" ");
  box.textContent = text || "The first part appears after a few minutes.";
  box.scrollTop = box.scrollHeight;
}

async function startMeeting() {
  const p = currentProfile();
  if (!p.apiKey) {
    toast("Add your API key first");
    go("settings");
    return;
  }
  if (dictation.state !== "idle") return;
  let stream;
  try {
    stream = await getMic();
  } catch (e) {
    toast(micErrorText(e), 4000);
    return;
  }
  const item = {
    id: uid(),
    profileId: p.id,
    kind: "meeting",
    title: $("meetingTitle").value.trim(),
    titleFromUser: !!$("meetingTitle").value.trim(),
    text: "",
    chunkTexts: [],
    summary: "",
    status: "recording",
    createdAt: Date.now(),
    updatedAt: Date.now(),
    durationSec: 0,
  };
  await putItem(item);
  Object.assign(meeting, {
    active: true,
    itemId: item.id,
    profile: p,
    chunkIndex: 0,
    queue: [],
    running: false,
    texts: [],
    failed: new Set(),
    stopping: false,
    startedAt: performance.now(),
  });
  stream.getAudioTracks().forEach((t) => (t.onended = () => meeting.active && onMeetingInterrupted()));
  startMeetingChunk(stream);
  meeting.tickTimer = setInterval(() => {
    $("meetingTimer").textContent = fmtTime((performance.now() - meeting.startedAt) / 1000);
  }, 500);
  $("meetingTimer").textContent = "0:00";
  renderLiveText();
  updateQueueLabel();
  showMeetingPane("live");
  keepAwake(true);
}

// Each chunk is its own recorder, so every part is a complete audio file the service can read.
function startMeetingChunk(stream) {
  const mime = pickMime();
  const rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
  const index = meeting.chunkIndex;
  const pieces = [];
  const itemId = meeting.itemId;
  meeting.recorder = rec;
  rec.ondataavailable = async (e) => {
    if (!e.data?.size) return;
    pieces.push(e.data);
    // Save what we have so far, so a crash or a locked phone loses at most a few seconds.
    await putAudio({
      id: `${itemId}:${index}`,
      itemId,
      index,
      blob: new Blob(pieces, { type: rec.mimeType || e.data.type }),
      partial: true,
    }).catch(() => {});
  };
  rec.saved = new Promise((resolve) => {
    rec.onstop = async () => {
      const blob = new Blob(pieces, { type: rec.mimeType || pieces[0]?.type || "audio/webm" });
      if (blob.size > 0) {
        await putAudio({ id: `${itemId}:${index}`, itemId, index, blob, partial: false }).catch(() => {});
        enqueueChunk(index, blob);
      }
      resolve();
    };
  });
  rec.start(10000);
  const ms = Math.min(10, Math.max(1, Number(meeting.profile.chunkMinutes) || 5)) * 60 * 1000;
  meeting.chunkTimer = setTimeout(() => {
    if (!meeting.active || meeting.stopping) return;
    meeting.chunkIndex++;
    rec.stop();
    startMeetingChunk(stream);
  }, ms);
}

function enqueueChunk(index, blob) {
  meeting.queue.push({ index, blob });
  updateQueueLabel();
  runQueue();
}
async function runQueue() {
  if (meeting.running) return;
  meeting.running = true;
  while (meeting.queue.length) {
    meeting.queue.sort((a, b) => a.index - b.index);
    const { index, blob } = meeting.queue.shift();
    updateQueueLabel();
    try {
      const prev = meeting.texts.slice(0, index).filter(Boolean).join(" ");
      const text = await transcribe(blob, meeting.profile, { prompt: sttPrompt(meeting.profile, prev) });
      meeting.texts[index] = SILENCE_HALLUCINATIONS.test(text) ? "" : text;
      meeting.failed.delete(index);
    } catch (e) {
      meeting.failed.add(index);
      meeting.texts[index] = meeting.texts[index] || "";
      toast(`A part didn't transcribe: ${e.message}`, 3500);
    }
    await patchItem(meeting.itemId, { chunkTexts: meeting.texts.slice(), text: meeting.texts.filter(Boolean).join("\n\n") });
    renderLiveText();
  }
  meeting.running = false;
  updateQueueLabel();
}
async function drainQueue() {
  while (meeting.running || meeting.queue.length) await sleep(200);
}

async function stopMeeting() {
  if (!meeting.active || meeting.stopping) return;
  meeting.stopping = true;
  clearTimeout(meeting.chunkTimer);
  clearInterval(meeting.tickTimer);
  const duration = Math.round((performance.now() - meeting.startedAt) / 1000);
  showMeetingPane("working");
  setWorking("Finishing the recording…", 0.1);
  await stopRecorder(meeting.recorder);
  await meeting.recorder?.saved; // the last part is saved and queued
  releaseMicNow();
  keepAwake(false);
  const total = meeting.chunkIndex + 1;
  while (meeting.running || meeting.queue.length) {
    const done = meeting.texts.filter((t) => t !== undefined).length;
    setWorking(`Transcribing… (${Math.min(done, total)} of ${total} parts)`, 0.1 + 0.6 * (done / total));
    await sleep(300);
  }
  meeting.active = false;
  await patchItem(meeting.itemId, { durationSec: duration });
  await finishMeeting(meeting.itemId, meeting.profile, { failedParts: [...meeting.failed] });
}

async function onMeetingInterrupted() {
  toast("The microphone stopped. Saving what was recorded.", 4000);
  await stopMeeting();
}

// Summarize, tidy up audio, open the result. Shared by live meetings, uploads and retries.
async function finishMeeting(itemId, profile, { failedParts = [] } = {}) {
  showMeetingPane("working");
  const item = await getItem(itemId);
  const transcript = (item.chunkTexts || []).filter(Boolean).join("\n\n").trim();
  let summary = "";
  let title = item.title;
  let summaryError = "";
  if (transcript) {
    setWorking("Writing the summary…", 0.8);
    try {
      const r = await summarize(profile, transcript, { wantTitle: !item.titleFromUser });
      summary = r.notes;
      if (!item.titleFromUser && r.title) title = r.title;
    } catch (e) {
      summaryError = e.message;
    }
  }
  if (!title) title = `Meeting ${fmtDate(item.createdAt)}`;
  const status = failedParts.length ? "partial" : transcript ? "done" : "empty";
  await patchItem(itemId, {
    text: transcript,
    summary,
    summaryError,
    title,
    status,
    failedParts,
  });
  if (!failedParts.length && !profile.keepAudio) await deleteAudioFor(itemId);
  setWorking("Done", 1);
  showMeetingPane("idle");
  $("meetingTitle").value = "";
  $("meetingProgress").style.width = "0";
  if (summaryError) toast(`Summary failed: ${summaryError}`, 4000);
  openDetail(itemId);
}

$("meetingStartBtn").addEventListener("click", startMeeting);
$("meetingStopBtn").addEventListener("click", stopMeeting);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && meeting.active && !meeting.stopping) keepAwake(true);
});
window.addEventListener("beforeunload", (e) => {
  if (meeting.active) {
    e.preventDefault();
    e.returnValue = "";
  }
});

// ---------- uploads ----------
function encodeWav(samples, rate) {
  const buf = new ArrayBuffer(44 + samples.length * 2);
  const v = new DataView(buf);
  const w = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  w(0, "RIFF");
  v.setUint32(4, 36 + samples.length * 2, true);
  w(8, "WAVE");
  w(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  w(36, "data");
  v.setUint32(40, samples.length * 2, true);
  let o = 44;
  for (let i = 0; i < samples.length; i++, o += 2) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    v.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Blob([buf], { type: "audio/wav" });
}

// Big files are decoded at 16 kHz mono and cut into 5-minute WAV parts (about 9.6 MB each).
async function splitLargeAudio(file, onProgress) {
  const Ctx = window.AudioContext || window.webkitAudioContext;
  const ctx = new Ctx({ sampleRate: 16000 });
  try {
    onProgress?.("Reading the recording…");
    const audio = await ctx.decodeAudioData(await file.arrayBuffer());
    const rate = audio.sampleRate;
    const len = audio.length;
    const mono = new Float32Array(len);
    for (let c = 0; c < audio.numberOfChannels; c++) {
      const d = audio.getChannelData(c);
      for (let i = 0; i < len; i++) mono[i] += d[i] / audio.numberOfChannels;
    }
    const per = rate * 300;
    const parts = [];
    for (let i = 0; i < len; i += per) parts.push(encodeWav(mono.subarray(i, Math.min(len, i + per)), rate));
    return { parts, durationSec: Math.round(len / rate) };
  } finally {
    ctx.close?.();
  }
}

async function transcribeUpload(file) {
  const p = currentProfile();
  if (!p.apiKey) {
    toast("Add your API key first");
    go("settings");
    return;
  }
  showMeetingPane("working");
  setWorking("Preparing…", 0.05);
  const name = file.name.replace(/\.[^.]+$/, "");
  const item = {
    id: uid(),
    profileId: p.id,
    kind: "meeting",
    title: $("meetingTitle").value.trim() || "",
    titleFromUser: !!$("meetingTitle").value.trim(),
    sourceName: name,
    text: "",
    chunkTexts: [],
    summary: "",
    status: "transcribing",
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  await putItem(item);
  let parts;
  try {
    if (file.size <= MAX_UPLOAD_BYTES) parts = [file];
    else {
      const r = await splitLargeAudio(file, (t) => setWorking(t, 0.1));
      parts = r.parts;
      await patchItem(item.id, { durationSec: r.durationSec });
    }
  } catch (e) {
    await patchItem(item.id, { status: "failed", summaryError: "Couldn't read that file." });
    showMeetingPane("idle");
    toast("Couldn't read that file. Try a shorter recording or an .m4a/.mp3.", 5000);
    return;
  }
  const texts = [];
  const failed = [];
  for (let i = 0; i < parts.length; i++) {
    await putAudio({ id: `${item.id}:${i}`, itemId: item.id, index: i, blob: parts[i], name: file.name, partial: false });
  }
  for (let i = 0; i < parts.length; i++) {
    setWorking(`Transcribing… (${i + 1} of ${parts.length})`, 0.1 + 0.6 * (i / parts.length));
    try {
      texts[i] = await transcribe(parts[i], p, {
        prompt: sttPrompt(p, texts.join(" ")),
        filename: parts[i] === file ? file.name : `part${i}.wav`,
      });
    } catch (e) {
      texts[i] = "";
      failed.push(i);
      toast(e.message, 4000);
      if (/API key/.test(e.message)) break;
    }
    await patchItem(item.id, { chunkTexts: texts.slice() });
  }
  await finishMeeting(item.id, p, { failedParts: failed });
}
$("meetingFile").addEventListener("change", (e) => {
  const f = e.target.files?.[0];
  e.target.value = "";
  if (f) transcribeUpload(f);
});

// ---------- history + detail ----------
async function renderHistory() {
  const p = currentProfile();
  const q = $("historySearch").value.trim().toLowerCase();
  const items = (await listItems(p.id))
    .filter((i) => !q || `${i.title} ${i.text} ${i.summary || ""}`.toLowerCase().includes(q))
    .sort((a, b) => b.createdAt - a.createdAt);
  const ul = $("historyList");
  ul.innerHTML = "";
  $("historyEmpty").classList.toggle("hidden", items.length > 0);
  for (const i of items) {
    const li = document.createElement("li");
    const kind = i.kind === "meeting" ? `Meeting${i.durationSec ? " · " + fmtTime(i.durationSec) : ""}` : "Dictation";
    const snippet = i.kind === "meeting" ? (i.summary || i.text || statusText(i)).replace(/[#*]/g, "") : i.text;
    li.innerHTML = `
      <div class="h-top"><span class="h-title"></span><span class="h-kind"></span></div>
      <div class="h-snip"></div>`;
    li.querySelector(".h-title").textContent = i.title || "Untitled";
    li.querySelector(".h-kind").textContent = `${kind} · ${fmtDate(i.createdAt)}`;
    li.querySelector(".h-snip").textContent = snippet || "";
    if (i.kind === "dictation") {
      const b = document.createElement("button");
      b.className = "btn small h-copy";
      b.type = "button";
      b.textContent = "Copy";
      b.addEventListener("click", (e) => {
        e.stopPropagation();
        copyText(i.text);
      });
      li.querySelector(".h-snip").before(b);
    }
    li.addEventListener("click", () => openDetail(i.id));
    ul.appendChild(li);
  }
}
$("historySearch").addEventListener("input", renderHistory);

function statusText(i) {
  return (
    {
      recording: "Recording was interrupted. Open to transcribe what was saved.",
      transcribing: "Transcription was interrupted. Open to retry.",
      partial: "Some parts didn't transcribe. Open to retry.",
      failed: "Couldn't transcribe.",
      empty: "No speech found.",
    }[i.status] || ""
  );
}

let detailId = null;
async function openDetail(id) {
  const item = await getItem(id);
  if (!item) return go("history");
  detailId = id;
  $("detailTitle").textContent = item.title || "Untitled";
  const bits = [fmtDate(item.createdAt)];
  if (item.durationSec) bits.push(fmtTime(item.durationSec));
  if (item.sourceName) bits.push(`from ${item.sourceName}`);
  $("detailMeta").textContent = bits.join(" · ");
  const isMeeting = item.kind === "meeting";
  $("detailSummaryWrap").classList.toggle("hidden", !isMeeting);
  if (isMeeting) {
    $("detailSummary").innerHTML = item.summary
      ? renderMarkdown(item.summary)
      : `<p class="muted">${escapeHtml(item.summaryError ? "Summary failed: " + item.summaryError : "No summary yet.")}</p>`;
  }
  $("detailText").textContent = item.text || (item.chunkTexts || []).filter(Boolean).join("\n\n") || "(no transcript)";

  const audio = isMeeting ? await audioFor(id) : [];
  const needsRetry = isMeeting && audio.length && ["recording", "transcribing", "partial", "failed"].includes(item.status);
  $("detailRetryWrap").classList.toggle("hidden", !needsRetry);
  if (needsRetry) $("detailRetryText").textContent = statusText(item);
  go("detail");
}

$("detailTitle").addEventListener("blur", async () => {
  if (!detailId) return;
  const t = $("detailTitle").textContent.trim();
  if (t) await patchItem(detailId, { title: t, titleFromUser: true });
});
$("detailTitle").addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    e.currentTarget.blur();
  }
});
$("detailCopyText").addEventListener("click", async () => {
  const i = await getItem(detailId);
  if (i) copyText(i.text || "");
});
$("detailCopySummary").addEventListener("click", async () => {
  const i = await getItem(detailId);
  if (i?.summary) copyText(`${i.title}\n\n${i.summary}`);
});
$("detailShare").addEventListener("click", async () => {
  const i = await getItem(detailId);
  if (!i) return;
  shareText(`${i.title}\n\n${i.summary || ""}\n\n---\nTranscript\n\n${i.text || ""}`.trim(), i.title);
});
$("detailResummarize").addEventListener("click", async () => {
  const i = await getItem(detailId);
  if (!i?.text) return toast("No transcript to summarize");
  const btn = $("detailResummarize");
  btn.disabled = true;
  btn.textContent = "Working…";
  try {
    const r = await summarize(currentProfile(), i.text, { wantTitle: false });
    await patchItem(i.id, { summary: r.notes, summaryError: "" });
    openDetail(i.id);
  } catch (e) {
    toast(e.message, 4000);
  } finally {
    btn.disabled = false;
    btn.textContent = "Redo summary";
  }
});
$("detailRetry").addEventListener("click", async () => {
  const item = await getItem(detailId);
  if (!item) return;
  const p = currentProfile();
  if (meeting.active) return toast("Finish the current recording first");
  go("meeting");
  showMeetingPane("working");
  const recs = (await audioFor(item.id)).sort((a, b) => a.index - b.index);
  const texts = item.chunkTexts || [];
  const failed = [];
  for (let k = 0; k < recs.length; k++) {
    const r = recs[k];
    if (texts[r.index] && !(item.failedParts || []).includes(r.index) && item.status !== "recording") continue;
    setWorking(`Transcribing… (${k + 1} of ${recs.length})`, 0.1 + 0.6 * (k / recs.length));
    try {
      texts[r.index] = await transcribe(r.blob, p, {
        prompt: sttPrompt(p, texts.slice(0, r.index).filter(Boolean).join(" ")),
        filename: r.name,
      });
    } catch (e) {
      failed.push(r.index);
      toast(e.message, 4000);
    }
    await patchItem(item.id, { chunkTexts: texts.slice() });
  }
  await finishMeeting(item.id, p, { failedParts: failed });
});
$("detailDelete").addEventListener("click", async () => {
  if (!detailId || !confirm("Delete this for good?")) return;
  await deleteAudioFor(detailId);
  await deleteItemRow(detailId);
  detailId = null;
  go("history");
});

// ---------- settings + profiles ----------
function renderSettings() {
  const p = currentProfile();
  const prov = PROVIDERS[p.provider] || PROVIDERS.groq;
  $("settingsProfileName").textContent = p.name;
  $("setName").value = p.name;
  $("setProvider").value = p.provider;
  $("setKey").value = p.apiKey;
  $("keyHelp").textContent = prov.keyHelp;
  $("setLanguage").value = p.language ?? "";
  $("setCleanup").checked = !!p.cleanup;
  $("setVocab").value = p.vocab || "";
  $("setSummaryStyle").value = p.summaryStyle || DEFAULT_SUMMARY_STYLE;
  $("setSttModel").value = p.sttModel || prov.sttModel;
  $("setLlmModel").value = p.llmModel || prov.llmModel;
  $("setChunkMin").value = p.chunkMinutes || 5;
  $("setKeepAudio").checked = !!p.keepAudio;
  $("settingsMsg").textContent = "";
  renderProfileList($("profileList"));
}

$("setProvider").addEventListener("change", () => {
  const next = PROVIDERS[$("setProvider").value];
  const isDefault = (v, key) => Object.values(PROVIDERS).some((pr) => pr[key] === v) || !v;
  if (isDefault($("setSttModel").value, "sttModel")) $("setSttModel").value = next.sttModel;
  if (isDefault($("setLlmModel").value, "llmModel")) $("setLlmModel").value = next.llmModel;
  $("keyHelp").textContent = next.keyHelp;
});
$("resetModels").addEventListener("click", () => {
  const prov = PROVIDERS[$("setProvider").value];
  $("setSttModel").value = prov.sttModel;
  $("setLlmModel").value = prov.llmModel;
});

function readSettingsForm() {
  return {
    name: $("setName").value.trim() || "Me",
    provider: $("setProvider").value,
    apiKey: $("setKey").value.trim(),
    language: $("setLanguage").value,
    cleanup: $("setCleanup").checked,
    vocab: $("setVocab").value,
    summaryStyle: $("setSummaryStyle").value.trim() || DEFAULT_SUMMARY_STYLE,
    sttModel: $("setSttModel").value.trim(),
    llmModel: $("setLlmModel").value.trim(),
    chunkMinutes: Math.min(10, Math.max(1, Number($("setChunkMin").value) || 5)),
    keepAudio: $("setKeepAudio").checked,
  };
}
$("settingsForm").addEventListener("submit", (e) => {
  e.preventDefault();
  updateProfile(readSettingsForm());
  renderHeader();
  renderSettings();
  $("settingsMsg").textContent = "Saved.";
  toast("Saved");
});
$("testKey").addEventListener("click", async () => {
  const s = readSettingsForm();
  const prov = PROVIDERS[s.provider];
  $("settingsMsg").textContent = "Checking…";
  try {
    const res = await fetch(`${prov.base}/models`, { headers: { Authorization: `Bearer ${s.apiKey}` } });
    if (!res.ok) throw await apiError(res);
    const j = await res.json();
    const ids = (j.data || []).map((m) => m.id);
    const missing = [s.sttModel, s.llmModel].filter((m) => ids.length && !ids.includes(m));
    $("settingsMsg").textContent = missing.length
      ? `Key works, but these models aren't offered: ${missing.join(", ")}. Change them under Advanced.`
      : "Key works. Don't forget to Save.";
  } catch (e) {
    $("settingsMsg").textContent = e instanceof TypeError ? "Couldn't reach the service." : e.message;
  }
});

function renderProfileList(ul, { onPick } = {}) {
  const cur = currentProfile();
  ul.innerHTML = "";
  for (const p of loadProfiles()) {
    const li = document.createElement("li");
    li.className = p.id === cur.id ? "current" : "";
    li.innerHTML = `<span class="avatar"></span><span class="p-name"></span><span class="p-tag"></span>`;
    li.querySelector(".avatar").textContent = p.name.charAt(0).toUpperCase();
    li.querySelector(".p-name").textContent = p.name;
    li.querySelector(".p-tag").textContent = p.id === cur.id ? "Using now" : p.apiKey ? "" : "Not set up";
    li.addEventListener("click", () => {
      switchProfile(p.id);
      onPick?.();
    });
    ul.appendChild(li);
  }
}
function switchProfile(id) {
  if (meeting.active) return toast("Finish the current recording first");
  localStorage.setItem(LS_CURRENT, id);
  $("dictateText").value = "";
  renderHeader();
  go(currentView === "settings" ? "settings" : currentView);
}
function addProfile() {
  if (meeting.active) return toast("Finish the current recording first");
  const name = prompt("Their name?");
  if (!name?.trim()) return;
  const p = newProfile(name.trim());
  const list = loadProfiles();
  list.push(p);
  saveProfiles(list);
  localStorage.setItem(LS_CURRENT, p.id);
  renderHeader();
  $("profileDialog").open && $("profileDialog").close();
  go("settings");
  toast(`Set up ${p.name}: add their key`);
}
$("addProfile").addEventListener("click", addProfile);
$("dialogAdd").addEventListener("click", addProfile);
$("profileBtn").addEventListener("click", () => {
  renderProfileList($("profilePickList"), { onPick: () => $("profileDialog").close() });
  $("profileDialog").showModal();
});
$("deleteProfile").addEventListener("click", async () => {
  const list = loadProfiles();
  if (list.length < 2) return toast("Add another person before deleting this one");
  const p = currentProfile();
  if (!confirm(`Delete ${p.name} and all of their history on this phone?`)) return;
  for (const i of await listItems(p.id)) {
    await deleteAudioFor(i.id);
    await deleteItemRow(i.id);
  }
  saveProfiles(list.filter((x) => x.id !== p.id));
  localStorage.removeItem(LS_CURRENT);
  ensureProfile();
  renderHeader();
  go("settings");
});
$("exportData").addEventListener("click", async () => {
  const p = currentProfile();
  const items = await listItems(p.id);
  const { apiKey, ...settings } = p;
  const data = { exportedAt: new Date().toISOString(), profile: settings, items };
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  const file = new File([blob], `whispr-${p.name.toLowerCase().replace(/\W+/g, "-")}.json`, { type: "application/json" });
  if (navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: "Whispr export" });
      return;
    } catch (e) {
      if (e?.name === "AbortError") return;
    }
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = file.name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
});

// ---------- recovery: meetings cut off by a crash or a locked phone ----------
async function markInterrupted() {
  for (const p of loadProfiles()) {
    for (const i of await listItems(p.id)) {
      if (i.kind === "meeting" && (i.status === "recording" || i.status === "transcribing")) {
        const audio = await audioFor(i.id);
        if (!audio.length && !(i.chunkTexts || []).some(Boolean)) {
          await deleteItemRow(i.id);
          continue;
        }
        if (!i.title) await patchItem(i.id, { title: `Meeting ${fmtDate(i.createdAt)}` });
      }
    }
  }
}

// ---------- install hint (iPhone Safari, not yet on the home screen) ----------
function maybeShowInstallHint() {
  const standalone = window.matchMedia("(display-mode: standalone)").matches || navigator.standalone;
  const ios = /iphone|ipad|ipod/i.test(navigator.userAgent);
  if (ios && !standalone && !localStorage.getItem("whispr.installHintSeen")) {
    $("installHint").classList.remove("hidden");
  }
}
$("installHintClose").addEventListener("click", () => {
  localStorage.setItem("whispr.installHintSeen", "1");
  $("installHint").classList.add("hidden");
});

// ---------- start ----------
ensureProfile();
renderHeader();
renderDictateHint();
maybeShowInstallHint();
markInterrupted().catch(() => {});
if (!currentProfile().apiKey && loadProfiles().length === 1) go("settings");
if ("serviceWorker" in navigator && location.protocol !== "file:") {
  navigator.serviceWorker.register("sw.js").catch(() => {});
}

// Exposed for tests.
window.__whispr = { renderMarkdown, encodeWav, extFor, vocabList, PROVIDERS };
