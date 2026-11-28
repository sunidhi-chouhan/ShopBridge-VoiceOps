// Automated demo recording: drives the real app in headless Chrome, feeds the seller's recorded voice in as the
// microphone, records the Gemini agent's spoken replies from the page, captures screen frames and logs a timeline.
//
// 2-minute submission video. Usage: BASE=https://<cloud-run-host> node scripts/video/record-2min.mjs [--only a3] [--no-reset] [--out dir]
// Needs: google-chrome, video-build/voice/*.wav (from recordings/), video-build/narration/*.wav (from tts.mjs).
// Output: <out>/frames-{seller,buyer}/*.jpg, <out>/timeline.json, <out>/agent-*.webm
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const require = createRequire(path.resolve("package.json"));
const WebSocket = require("ws");

const BASE = (process.env.BASE || "http://127.0.0.1:8795").replace(/\/$/, "");
const arg = (name) => { const i = process.argv.indexOf(name); return i > -1 ? process.argv[i + 1] : null; };
const ONLY = (arg("--only") || "").split(",").filter(Boolean);
const RESET = !process.argv.includes("--no-reset");
const OUT = path.resolve(arg("--out") || `video-build/run-${new Date().toISOString().replace(/[:.]/g, "-")}`);
const W = 1920, H = 1080;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => Date.now();
const durationOf = (file) => { const b = readFileSync(file); return (b.length - 44) / (b.readUInt32LE(28)); };
const narr = JSON.parse(readFileSync(process.env.NARRATION || "scripts/video/narration-2min.json", "utf8"));
const narrationSec = (id) => durationOf(`video-build/narration/${id}.wav`);

mkdirSync(OUT, { recursive: true });
const timeline = [];
const audioFiles = new Set();
const log = (type, data = {}) => { const e = { t: now(), type, ...data }; timeline.push(e); console.log(new Date(e.t).toISOString().slice(11, 23), type, JSON.stringify(data)); };

// ---------------------------------------------------------------------------
// Chrome + CDP
// ---------------------------------------------------------------------------
const port = 9400 + Math.floor(Math.random() * 400);
const chrome = spawn("google-chrome", [
  "--headless=new", `--remote-debugging-port=${port}`, "--no-first-run", "--no-default-browser-check",
  "--autoplay-policy=no-user-gesture-required", "--use-fake-ui-for-media-stream",
  "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows",
  `--window-size=${W},${H}`, `--user-data-dir=${OUT}/chrome-profile`, "about:blank",
], { stdio: "ignore" });
process.on("exit", () => chrome.kill());

let version;
for (let i = 0; i < 60 && !version; i++) { try { version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json(); } catch { await sleep(250); } }
const browserWs = new WebSocket(version.webSocketDebuggerUrl);
await new Promise((r) => browserWs.on("open", r));
let seq = 0;
const pending = new Map();
const handlers = new Map(); // sessionId -> fn(method, params)
browserWs.on("message", (raw) => {
  const m = JSON.parse(raw);
  if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result); return; }
  if (m.method && m.sessionId && handlers.has(m.sessionId)) handlers.get(m.sessionId)(m.method, m.params);
});
const cdp = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
  const id = ++seq;
  pending.set(id, { resolve, reject });
  browserWs.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
});

// Injected before any page script: fake microphone fed from __say(), and a tap on the agent's audio output.
const SHIM = `(() => {
  const AC = window.AudioContext; let vctx = null, vdest = null;
  function ensure() {
    if (vctx) return;
    vctx = new AC({ sampleRate: 48000 }); vdest = vctx.createMediaStreamDestination();
    const k = vctx.createConstantSource(); const g = vctx.createGain(); g.gain.value = 0; k.connect(g); g.connect(vdest); k.start();
  }
  const md = navigator.mediaDevices || (navigator.mediaDevices = {});
  md.getUserMedia = async () => { ensure(); await vctx.resume(); return vdest.stream; };
  window.__say = async (b64) => {
    ensure(); await vctx.resume();
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const buf = await vctx.decodeAudioData(bytes.buffer);
    const s = vctx.createBufferSource(); s.buffer = buf; s.connect(vdest); s.start();
    return { t: Date.now(), dur: buf.duration };
  };
  window.__rec = [];
  const orig = AudioNode.prototype.connect;
  AudioNode.prototype.connect = function (target, ...rest) {
    const r = orig.call(this, target, ...rest);
    try {
      const ctx = this.context;
      if (target === ctx.destination && ctx !== vctx) {
        if (!ctx.__tap) {
          ctx.__tap = ctx.createMediaStreamDestination();
          // Stream every chunk to the recorder process at once, so a page reload never loses the agent's audio.
          const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
          const mr = new MediaRecorder(ctx.__tap.stream, { mimeType: "audio/webm;codecs=opus" });
          let start = Date.now();
          mr.onstart = () => { start = Date.now(); };
          mr.ondataavailable = async (e) => {
            if (!e.data.size) return;
            const u = new Uint8Array(await e.data.arrayBuffer());
            let s = ""; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
            window.__sendAudio && window.__sendAudio(JSON.stringify({ id, start, b64: btoa(s) }));
          };
          mr.start(500);
          window.__rec.push({ mr });
        }
        orig.call(this, ctx.__tap);
      }
    } catch (e) { console.warn("tap failed", e); }
    return r;
  };
  window.__flushRec = async () => { for (const r of window.__rec) if (r.mr.state !== "inactive") { r.mr.requestData(); } await new Promise((r) => setTimeout(r, 400)); };
})();`;

async function openPage(name) {
  const { browserContextId } = await cdp("Target.createBrowserContext");
  const { targetId } = await cdp("Target.createTarget", { url: "about:blank", browserContextId });
  const { sessionId } = await cdp("Target.attachToTarget", { targetId, flatten: true });
  const dir = path.join(OUT, `frames-${name}`);
  mkdirSync(dir, { recursive: true });
  let frames = 0;
  const page = {
    name, sessionId, browserContextId,
    send: (m, p) => cdp(m, p, sessionId),
    async eval(expr) {
      const r = await cdp("Runtime.evaluate", { expression: `(async()=>{${expr}})()`, awaitPromise: true, returnByValue: true }, sessionId);
      if (r.exceptionDetails) throw new Error(`${name} eval: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
      return r.result.value;
    },
  };
  handlers.set(sessionId, (method, params) => {
    if (method === "Runtime.consoleAPICalled" || method === "Runtime.exceptionThrown") {
      const text = method === "Runtime.exceptionThrown"
        ? `EXCEPTION ${params.exceptionDetails?.exception?.description ?? params.exceptionDetails?.text}`
        : `${params.type} ${params.args.map((a) => a.value ?? a.description ?? "").join(" ")}`;
      appendFileSync(path.join(OUT, `console-${name}.log`), `${new Date().toISOString()} ${text}\n`);
      return;
    }
    if (method === "Runtime.bindingCalled" && params.name === "__sendAudio") {
      const { id, start, b64 } = JSON.parse(params.payload);
      const file = `agent-${name}-${id}.webm`;
      if (!audioFiles.has(file)) { audioFiles.add(file); timeline.push({ t: start, type: "agent_audio", page: name, file }); }
      appendFileSync(path.join(OUT, file), Buffer.from(b64, "base64"));
      return;
    }
    if (method === "Page.screencastFrame") {
      const ts = Math.round(params.metadata.timestamp * 1000);
      writeFileSync(path.join(dir, `${ts}.jpg`), Buffer.from(params.data, "base64"));
      frames++;
      cdp("Page.screencastFrameAck", { sessionId: params.sessionId }, sessionId).catch(() => {});
    }
  });
  await page.send("Page.enable");
  await page.send("Runtime.enable");
  await page.send("Runtime.addBinding", { name: "__sendAudio" });
  await page.send("Emulation.setDeviceMetricsOverride", { width: W, height: H, deviceScaleFactor: 1, mobile: false });
  await page.send("Emulation.setFocusEmulationEnabled", { enabled: true });
  await page.send("Page.addScriptToEvaluateOnNewDocument", { source: SHIM });
  await page.send("Page.startScreencast", { format: "jpeg", quality: 88, maxWidth: W, maxHeight: H, everyNthFrame: 1 });
  page.frames = () => frames;
  return page;
}

// ---------------------------------------------------------------------------
// Page helpers
// ---------------------------------------------------------------------------
const voice = (id) => readFileSync(`video-build/voice/${id}.wav`).toString("base64");
const J = JSON.stringify;

async function goto(page, hash, { reload = true } = {}) {
  // Hash routes don't reload the page; reload so a changed sign-in takes effect.
  await page.eval(`await window.__flushRec?.();`).catch(() => {});
  await page.send("Page.navigate", { url: `${BASE}/${hash}` });
  await sleep(600);
  if (reload) await page.send("Page.reload", { ignoreCache: false });
  await sleep(reload ? 3500 : 1200);
}
async function signIn(page, account) {
  await page.eval(`await fetch("/api/demo",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({account:${J(account)}})});`);
}
async function waitFor(page, predicateJs, timeoutMs = 30000, label = "condition") {
  const end = now() + timeoutMs;
  while (now() < end) {
    try { if (await page.eval(`return Boolean(${predicateJs});`)) return true; } catch { /* page navigating */ }
    await sleep(300);
  }
  console.warn(`  ! timed out waiting for ${label}`);
  log("timeout", { label });
  return false;
}
async function click(page, selector, text = null, { required = true } = {}) {
  const ok = await page.eval(`
    const els = [...document.querySelectorAll(${J(selector)})].filter((e) => e.offsetParent !== null || e.getClientRects().length);
    const el = ${text === null ? "els[0]" : `els.find((e) => e.textContent.replace(/\\s+/g," ").trim().includes(${J(text)}))`};
    if (!el) return false;
    el.scrollIntoView({ block: "center", behavior: "smooth" });
    await new Promise((r) => setTimeout(r, 450));
    el.click(); return true;`);
  if (!ok && required) { console.warn(`  ! could not click ${selector} ${text ?? ""}`); log("miss", { selector, text }); }
  return ok;
}
async function typeInto(page, selector, text) {
  await page.eval(`const el=document.querySelector(${J(selector)}); el.scrollIntoView({block:"center"}); el.focus();`);
  await page.send("Input.insertText", { text });
}
async function playClip(page, id) {
  const r = JSON.parse(await page.eval(`return JSON.stringify(await window.__say(${J(voice(id))}));`));
  log("say", { page: page.name, id, t0: r.t, dur: r.dur });
  await sleep(r.dur * 1000 + 300);
}
const userTurns = (page) => page.eval(`return document.querySelectorAll('.vo-turn.is-user').length;`);
/**
 * Play one of the seller's clips and make sure the agent heard it (a new "You" line). Gemini Live occasionally
 * stops taking audio; then the clip is replayed, and as a last resort the session is restarted. Every failed
 * attempt is marked as a drop, so the edit only shows the take that worked.
 */
async function say(page, id) {
  // One voice session for the whole video: never restart it here (the demo allows 40 sessions per device per day).
  // If the agent did not hear the clip, replay it once; the failed attempt is cut from the edit.
  for (let attempt = 0; attempt < 2; attempt++) {
    const before = await userTurns(page);
    const from = now();
    await playClip(page, id);
    if (await waitFor(page, `document.querySelectorAll('.vo-turn.is-user').length > ${before}`, 8000, `agent heard ${id}`)) return true;
    log("drop", { from, to: now(), why: `not heard: ${id}` });
  }
  return false;
}
const readbacks = (page) => page.eval(`return document.querySelectorAll('.vo-readback').length;`);
async function waitNewReadback(page, before, timeout = 35000) {
  return waitFor(page, `document.querySelectorAll('.vo-readback').length > ${before}`, timeout, "approval card");
}
async function waitAgentIdle(page, timeout = 30000) {
  // Last transcript line is the agent's and is final, and stays that way for 1.5 s.
  const idle = `(() => { const t=[...document.querySelectorAll('.vo-turn')]; const l=t[t.length-1]; return l && l.classList.contains('is-agent') && !l.classList.contains('is-live'); })()`;
  const end = now() + timeout;
  while (now() < end) {
    if (await waitFor(page, idle, Math.max(500, end - now()), "agent idle")) { await sleep(1500); if (await page.eval(`return ${idle};`)) return true; }
  }
  return false;
}
async function smoothScroll(page, selectorOrNull, pixels, ms) {
  const steps = Math.max(1, Math.round(ms / 50));
  await page.eval(`
    const root = ${selectorOrNull ? `document.querySelector(${J(selectorOrNull)})` : "null"};
    const scroller = [...document.querySelectorAll("*")].find((e) => { const s=getComputedStyle(e); return (s.overflowY==="auto"||s.overflowY==="scroll") && e.scrollHeight > e.clientHeight + 50 && e.clientHeight > 400; }) || document.scrollingElement;
    for (let i = 0; i < ${steps}; i++) { scroller.scrollBy(0, ${pixels / steps}); await new Promise((r) => setTimeout(r, 50)); }`);
}
/** Signed in as the seller with a live voice session and the briefing finished (for retakes). */
async function ensureLive(page) {
  setCamera("seller");
  await signIn(page, "seller");
  await goto(page, "#/voice");
  if (await click(page, "button", "Start talking", { required: false })) {
    await waitFor(page, `document.querySelector('.vo-turn.is-agent')`, 30000, "briefing");
    await waitAgentIdle(page, 40000);
  }
  await sleep(1500);
}

async function voiceTab(page, label) {
  await click(page, '[role="tab"]', label);
  await sleep(1200);
}

// ---------------------------------------------------------------------------
// Scenes
// ---------------------------------------------------------------------------
let camera = "seller";
const setCamera = (name) => { if (camera !== name) { camera = name; log("camera", { name }); } };
/** What is on screen from this moment: spoken in the edit if a silence of more than 5 s follows. */
const explain = (text) => log("explain", { text });
const fast = async (fn) => { log("fast_start"); try { return await fn(); } finally { log("fast_end"); } };
async function hold(id) {
  const s = narr.scenes.find((x) => x.id === id);
  log("narration", { id, title: s.title, dur: narrationSec(id) });
  await sleep(narrationSec(id) * 1000 + 600);
}

const scenes = [];
const scene = (id, run, prep = null) => scenes.push({ id, run, prep });


// ---------------------------------------------------------------------------
// 2-minute story: cards (problem, feedback, proof, close) around live app scenes
// ---------------------------------------------------------------------------
const CARDS = "file://" + path.resolve("scripts/video/cards/story.html");
async function card(page, id) {
  await page.eval(`await window.__flushRec?.();`).catch(() => {});
  await page.send("Page.navigate", { url: `${CARDS}#${id}` });
  await sleep(500);
}

/** English subtitle drawn into the page itself, so it stays in sync with the recorded frames. */
async function caption(page, who, said, english) {
  const html = `<div style="font:700 19px/1.2 system-ui,sans-serif;letter-spacing:.14em;text-transform:uppercase;color:#e0a458;margin-bottom:8px">${who}</div>`
    + (said ? `<div style="font:600 31px/1.35 system-ui,sans-serif">“${said}”</div>` : "")
    + (english ? `<div style="font:400 26px/1.35 system-ui,sans-serif;color:#d9ccbb;margin-top:6px">${english}</div>` : "");
  await page.eval(`let c=document.getElementById('__cap');
    if(!c){c=document.createElement('div');c.id='__cap';Object.assign(c.style,{position:'fixed',right:'34px',bottom:'40px',maxWidth:'640px',padding:'18px 30px',borderRadius:'18px',background:'rgba(23,18,14,.9)',color:'#fff',zIndex:2147483647,textAlign:'left',boxShadow:'0 12px 40px rgba(0,0,0,.35)',pointerEvents:'none'});document.body.appendChild(c);}
    c.innerHTML=${J(html)}; c.style.display='block';`);
}
const clearCaption = (page) => page.eval(`const c=document.getElementById('__cap'); if(c) c.style.display='none';`).catch(() => {});

/** Hold-to-talk: press the button, play the seller's clip into the mic, release; wait until the agent heard it. */
async function holdSay(page, id) {
  const before = await userTurns(page);
  await page.eval(`document.querySelector('.vo-hold')?.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,pointerId:1}));`);
  await sleep(120);
  await playClip(page, id);
  await page.eval(`document.querySelector('.vo-hold')?.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,pointerId:1}));`);
  log("release", { id });
  return waitFor(page, `document.querySelectorAll('.vo-turn.is-user').length > ${before}`, 10000, `agent heard ${id}`);
}
const lastApprovalButton = (page, label) => page.eval(`
  const cards=[...document.querySelectorAll('.vo-approval')]; const c=cards[cards.length-1]; if(!c) return false;
  const b=[...c.querySelectorAll('button')].find((x)=>x.textContent.trim()===${J(label)}); if(!b) return false;
  b.scrollIntoView({block:'center',behavior:'smooth'}); await new Promise((r)=>setTimeout(r,500)); b.click(); return true;`);

let seller;

scene("c1_problem", async () => {
  setCamera("seller");
  await card(seller, "problem");
  await hold("c1_problem");
});

scene("c2_feedback", async () => {
  await card(seller, "feedback");
  await hold("c2_feedback");
  await sleep(600);
});

scene("a1_copilot", async () => {
  await goto(seller, "#/voice");
  await voiceTab(seller, "Co-pilot");
  await waitFor(seller, `document.querySelector('.cp-hero .dash-att')`, 20000, "co-pilot alerts");
  const narration = hold("a1_copilot");
  await sleep(3600);
  await seller.eval(`document.getElementById('cp-stock-h')?.scrollIntoView({block:'start',behavior:'smooth'});`);
  await sleep(2800);
  await seller.eval(`document.getElementById('cp-ins-h')?.scrollIntoView({block:'start',behavior:'smooth'});`);
  await narration;
  // Hold-to-talk session: before Meera says anything, the agent briefs her.
  await seller.eval(`window.scrollTo({top:0});`);
  await voiceTab(seller, "Voice agent");
  await click(seller, "button", "Start talking");
  await waitFor(seller, `document.querySelector('.vo-turn.is-agent')`, 30000, "briefing");
  await caption(seller, "Gemini Live · speaks first, unprompted", "", "Briefs her on what the co-pilot found (sari running out, late orders, a stuck parcel) and suggests what to do first.");
  await waitAgentIdle(seller, 40000);
  await clearCaption(seller);
});

scene("a3_reroute", async () => {
  await hold("a3_reroute");
  const n = await readbacks(seller);
  await caption(seller, "Meera · Hinglish · market noise", "1050 courier mein atka hai, dusre courier se bhej do.", "Order 1050 is stuck with the courier. Send it with another one.");
  await holdSay(seller, "v_reroute");
  await waitNewReadback(seller, n);
  await clearCaption(seller);
  await waitAgentIdle(seller);
  await caption(seller, "Meera", "Haan, bhej do.", "Yes, go ahead.");
  await holdSay(seller, "v_yes");
  await waitFor(seller, `/re-booked with/i.test(document.body.innerText)`, 30000, "re-booked");
  await clearCaption(seller);
  await waitAgentIdle(seller);
});

scene("a4_correction", async () => {
  await hold("a4_correction");
  const n = await readbacks(seller);
  await caption(seller, "Meera · TV in the background", "1051 ko pack kar do… nahi nahi, 1052 ko.", "Pack order 1051… no, no, 1052.");
  await holdSay(seller, "v_correction");
  await waitNewReadback(seller, n);
  await clearCaption(seller);
  await waitAgentIdle(seller);
  await caption(seller, "Only the corrected order is proposed", "", "She cancels it with a tap: nothing changes without her.");
  await lastApprovalButton(seller, "Cancel");
  await sleep(1800);
  await clearCaption(seller);
});

scene("a5_refund", async () => {
  await hold("a5_refund");
  const n = await readbacks(seller);
  await caption(seller, "Meera · Hinglish", "1042 ka poora paisa wapas kar do.", "Refund order 1042 in full.");
  await holdSay(seller, "v_refund");
  await waitNewReadback(seller, n);
  await clearCaption(seller);
  await waitAgentIdle(seller);
  await caption(seller, "Meera says yes", "Haan, bhej do.", "A spoken yes is refused for refunds.");
  await holdSay(seller, "v_yes");
  await waitAgentIdle(seller, 20000);
  await caption(seller, "Meera taps Approve", "", "Only a tap on screen executes a refund.");
  await lastApprovalButton(seller, "Approve");
  await waitFor(seller, `/Refund of/i.test(document.body.innerText)`, 20000, "refund done");
  await waitAgentIdle(seller, 15000);
  await clearCaption(seller);
});

scene("c3_proof", async () => {
  await seller.eval(`document.querySelector('.vo-controls button')?.textContent.includes('End') && document.querySelector('.vo-controls button').click();`).catch(() => {});
  await card(seller, "proof");
  await hold("c3_proof");
  await sleep(1200);
});

scene("c4_close", async () => {
  await card(seller, "close");
  await hold("c4_close");
  await sleep(1500);
});

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------
seller = await openPage("seller");
await goto(seller, "");
await signIn(seller, "seller");
await seller.eval(`try{localStorage.setItem("voiceops.holdToTalk","1")}catch{}`);

if (RESET) {
  console.log("Resetting demo data…");
  const shared = await seller.eval(`const r=await fetch("/api/demo/reset",{method:"POST",headers:{"Content-Type":"application/json","x-shopbridge-intent":"reset-demo"},body:JSON.stringify({confirm:"RESET"})}); return r.status;`);
  await sleep(4000);
  await signIn(seller, "seller");
  const voiceReset = await seller.eval(`const r=await fetch("/api/voiceops/demo/reset",{method:"POST",headers:{"Content-Type":"application/json"},body:"{}"}); return r.status + " " + (await r.text()).slice(0,160);`);
  log("reset", { shared, voice: voiceReset });
  // Off camera: scan, and read the chats once so the insights panel is filled.
  await goto(seller, "#/voice");
  await voiceTab(seller, "Co-pilot");
  await sleep(3000);
  if (await click(seller, "button", "Refresh insights", { required: false })) {
    await waitFor(seller, `document.querySelector('.cp-insight')`, 90000, "insights");
  }
}

log("start", { base: BASE, width: W, height: H });
for (const s of scenes) {
  if (ONLY.length && !ONLY.some((o) => s.id.startsWith(o))) continue;
  log("scene", { id: s.id, title: narr.scenes.find((x) => x.id === s.id)?.title ?? s.id, camera });
  try { await s.run(); } catch (error) { console.error(`  ! scene ${s.id} failed:`, error.message); log("error", { id: s.id, message: error.message }); }
  log("scene_end", { id: s.id });
}
log("end");
await seller.eval(`await window.__flushRec?.();`).catch(() => {});
await sleep(1500);
await seller.send("Page.stopScreencast").catch(() => {});
writeFileSync(path.join(OUT, "timeline.json"), JSON.stringify({ base: BASE, width: W, height: H, events: timeline.sort((a, b) => a.t - b.t) }, null, 2));
console.log(`\nSaved ${seller.frames()} frames, timeline and audio to ${OUT}`);
browserWs.close();
chrome.kill();
process.exit(0);
