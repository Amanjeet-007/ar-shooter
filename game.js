/* =========================================================
   Strike Zone AR, v0.6 (teams, ammo crates, motion controls, Bluetooth trigger, 4 weapons)
   - Back camera fills the screen; a pose model finds people.
   - The crosshair is the screen centre (= the frame centre, since
     the video is "object-fit: cover" and centred).
   - Fire -> hit.js decides head / body / limb.
     Training: damage is applied here to "TARGET n" dummies.
     Online:   color.js tells who the person is from their clothes;
               the hit goes to the host (net.js), which owns health,
               kills and respawns; every phone draws its state.
   ========================================================= */
import { PoseLandmarker, FilesetResolver } from "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14";
import { makeNet, cleanCode, CODE_LEN, MAX_HP, TEAMS } from "./net.js?v=6";
import { WEAPONS, WEAPON_LIST, damage } from "./weapons.js?v=6";
import { makeTrigger, bindingLabel, ALT_ACTIONS } from "./trigger.js?v=5";
import { makeMotion, angleDiff } from "./motion.js?v=7";
import { SHIRTS, PANTS, sampleBody, lookDistance, dist, fromHex } from "./color.js?v=5";

const Hit = window.Hit;
const WASM = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm";
const MODEL = "https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task";

const SWITCH_MS = 350;       // weapon change time
const TEAM_COLORS = ["#ff5a5e", "#4d9bff"];
// Ammo crates: placed in a compass direction around the player (needs the motion sensors);
// without sensors they appear on screen and are picked up with a tap
const CRATE = { first: 8000, every: 22000, max: 2, holdMs: 900, grab: 0.17, life: 90000 };
const FOV_LONG = 60;         // rough camera field of view along the screen's long side, degrees
const FAR_SIZE = 0.07;       // person smaller than this (share of frame) = far: scope crop helps
const TRAIN_RESPAWN_MS = 4000;
const LOST_MS = 1500;        // forget a person not seen for this long
const FRESH_MS = 450;        // poses older than this don't count for a shot
const MAX_PHOTOS = 20;
const ID_MATCH = 34;         // colour distance below which a person can be a player
const ID_MARGIN = 6;         // best match must beat the second best by this much
const ID_SIMILAR = 28;       // lobby warning: two players' shirts closer than this
const BONES = [[11, 12], [11, 13], [13, 15], [12, 14], [14, 16], [11, 23], [12, 24], [23, 24],
    [23, 25], [25, 27], [24, 26], [26, 28], [0, 7], [0, 8]];

const $ = (id) => document.getElementById(id);
const video = $("cam");
const still = $("still");
const canvas = $("fx");
const ctx = canvas.getContext("2d");
const gunwrap = $("gunwrap");
const sampler = document.createElement("canvas");
const sctx = sampler.getContext("2d", { willReadFrequently: true });
const cropCanvas = document.createElement("canvas");   // zoomed centre for the model while scoped
const cropCtx = cropCanvas.getContext("2d");

const S = {
    mode: "training",        // "training" | "online"
    running: false,
    model: null,
    modelLoading: null,
    cpu: false,
    src: null,
    stream: null,
    poses: [],
    links: [],               // links[i] = tracked person of poses[i]
    posesAt: 0,
    lastFrame: -1,
    targets: [],
    nextId: 1,
    aim: null,
    weapon: WEAPONS.pistol,
    allowed: WEAPON_LIST.map((w) => w.id),   // weapons this match lets you use
    mags: {},                // ammo left in the weapons not in hand
    reserve: {},             // spare rounds per weapon (limited ammo)
    limited: false,
    noAmmoAt: 0,
    crates: [],
    nextCrateAt: 0,
    lastTick: 0,
    ammo: WEAPONS.pistol.mag,
    switching: false,
    switchToken: 0,
    reloadToken: 0,
    scoped: false,
    zoom: 1,
    trigger: false,          // fire held down (SMG keeps firing)
    reloading: false,
    readyAt: 0,
    stats: { shots: 0, hits: 0, heads: 0, kills: 0, score: 0 },
    floats: [],
    photos: [],
    skeleton: false,
    name: "",
    wake: null,
    look: { shirt: null, pants: null },   // my clothes: { lab, hex, id | scanned }
};

// Online match as last told by the host (times converted to this phone's clock)
const O = { players: [], you: 0, goal: 5, weapons: [], mode: "ffa", ammo: "unlimited", st: "", winner: -1, winTeam: -1, countUntil: 0, p: [] };
const ALL_IDS = WEAPON_LIST.map((w) => w.id);
const meP = () => O.p[O.you];
const nameOf = (i) => (O.players[i] && O.players[i].name) || "?";
const teamOf = (i) => (O.players[i] && O.players[i].team) || 0;
const isTeams = () => O.mode === "teams";
const isEnemy = (i) => i !== O.you && (!isTeams() || teamOf(i) !== teamOf(O.you));
const teamScores = () => [0, 1].map((t) => O.players.reduce((n, p, i) => n + (p.team === t && O.p[i] ? O.p[i].k : 0), 0));

const buzz = (p) => { try { navigator.vibrate?.(p); } catch { /* not supported */ } };

/* ---------------- Sound (synthesised, no files) ---------------- */
const Sound = (() => {
    let ac = null;
    let noise = null;

    function init() {
        if (ac) { ac.resume?.(); return; }
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return;
        ac = new AC();
        const len = Math.floor(ac.sampleRate * 0.5);
        noise = ac.createBuffer(1, len, ac.sampleRate);
        const d = noise.getChannelData(0);
        for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
    }

    function out(node, t, peak, dur) {
        const g = ac.createGain();
        g.gain.setValueAtTime(0.0001, t);
        g.gain.exponentialRampToValueAtTime(peak, t + 0.004);
        g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
        node.connect(g);
        g.connect(ac.destination);
    }

    function tone(type, f1, f2, dur, peak, delay = 0) {
        if (!ac) return;
        const t = ac.currentTime + delay;
        const o = ac.createOscillator();
        o.type = type;
        o.frequency.setValueAtTime(f1, t);
        if (f2) o.frequency.exponentialRampToValueAtTime(f2, t + dur);
        out(o, t, peak, dur);
        o.start(t);
        o.stop(t + dur + 0.02);
    }

    function burst(dur, peak, freq, delay = 0) {
        if (!ac) return;
        const t = ac.currentTime + delay;
        const s = ac.createBufferSource();
        s.buffer = noise;
        const f = ac.createBiquadFilter();
        f.type = "lowpass";
        f.frequency.setValueAtTime(freq, t);
        f.frequency.exponentialRampToValueAtTime(250, t + dur);
        s.connect(f);
        out(f, t, peak, dur);
        s.start(t);
        s.stop(t + dur + 0.02);
    }

    return {
        init,
        shot(id) {
            if (id === "smg") { burst(0.12, 0.6, 5000); tone("sine", 190, 60, 0.1, 0.5); }
            else if (id === "shotgun") { burst(0.45, 1, 3200); tone("sine", 110, 32, 0.4, 0.95); }
            else if (id === "sniper") { burst(0.7, 1, 9000); tone("sine", 130, 28, 0.55, 0.95); tone("square", 2600, 700, 0.06, 0.12); }
            else { burst(0.22, 0.9, 6500); tone("sine", 150, 45, 0.18, 0.8); }
        },
        scope() { tone("triangle", 500, 950, 0.08, 0.12); },
        pickup() { tone("triangle", 660, 0, 0.08, 0.25); tone("triangle", 990, 0, 0.14, 0.25, 0.08); tone("triangle", 1320, 0, 0.16, 0.2, 0.16); },
        crate() { tone("sine", 880, 0, 0.07, 0.15); tone("sine", 880, 0, 0.07, 0.15, 0.14); },
        swap() { tone("square", 700, 0, 0.03, 0.12); tone("square", 480, 0, 0.04, 0.14, 0.15); },
        empty() { tone("square", 1900, 0, 0.03, 0.12); },
        reload(ms) { tone("square", 900, 0, 0.04, 0.18); tone("square", 620, 0, 0.05, 0.22, ms / 1000 - 0.25); },
        hit() { tone("sine", 1300, 0, 0.06, 0.35); },
        head() { tone("sine", 1900, 0, 0.25, 0.4); tone("sine", 2850, 0, 0.2, 0.2); },
        kill() { tone("sawtooth", 230, 70, 0.35, 0.25, 0.05); },
        hurt() { burst(0.12, 0.5, 900); tone("sine", 90, 50, 0.2, 0.6); },
        dead() { tone("sawtooth", 160, 40, 0.8, 0.3); },
        beep(hi) { tone("sine", hi ? 1320 : 660, 0, hi ? 0.35 : 0.15, 0.3); },
        shield() { tone("triangle", 2400, 1800, 0.12, 0.2); },
        unknown() { tone("square", 300, 0, 0.08, 0.12); },
    };
})();

/* ---------------- Source (camera, file or URL) ---------------- */
function srcSize() {
    if (S.src === video) return [video.videoWidth, video.videoHeight];
    if (S.src === still) return [still.naturalWidth, still.naturalHeight];
    return [0, 0];
}

function useSource(el) {
    S.src = el;
    video.hidden = el !== video;
    still.hidden = el !== still;
}

function stopSource() {
    S.stream?.getTracks().forEach((t) => t.stop());
    S.stream = null;
    video.pause();
    S.src = null;
}

const sourceAlive = () =>
    (S.src === video && (S.stream ? S.stream.active : !!video.src)) || (S.src === still && still.naturalWidth > 0);

async function startCamera() {
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) throw new Error("insecure");
    const stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 } },
    });
    S.stream = stream;
    video.removeAttribute("src");
    video.srcObject = stream;
    await video.play();
    useSource(video);
}

async function startVideoURL(url, remote) {
    stopSource();
    video.srcObject = null;
    if (remote) video.crossOrigin = "anonymous"; else video.removeAttribute("crossorigin");
    video.src = url;
    video.loop = true;
    video.muted = true;
    await video.play();
    useSource(video);
}

async function startImageURL(url, remote) {
    stopSource();
    if (remote) still.crossOrigin = "anonymous"; else still.removeAttribute("crossorigin");
    still.src = url;
    await still.decode();
    useSource(still);
}

// Testing helper: ?src=<image or video URL> plays a remote file instead of the camera
const testSrc = new URLSearchParams(location.search).get("src");
const testIsImage = !!testSrc && /\.(jpe?g|png|webp|gif)(\?|$)/i.test(testSrc);
function startTestSource() {
    return testIsImage ? startImageURL(testSrc, true) : startVideoURL(testSrc, true);
}

function cameraError(e) {
    if (e.message === "insecure") return "Camera needs HTTPS (or localhost). Open the game from an https:// link.";
    if (e.name === "NotAllowedError") return "Camera permission was blocked. Allow the camera for this site and try again.";
    if (e.name === "NotFoundError" || e.name === "OverconstrainedError") return "No camera found on this device.";
    return `Could not start the camera (${e.name || e.message}).`;
}

// Camera (or test file) ready? Asks for permission if needed. Returns an error text or "".
async function prepareSource() {
    if (sourceAlive()) return "";
    try {
        if (testSrc) await startTestSource(); else await startCamera();
        return "";
    } catch (e) {
        console.error(e);
        return testSrc ? `Could not open the test file (${e.name || e.message}).` : cameraError(e);
    }
}

/* ---------------- Pose model ---------------- */
async function makeModel(delegate) {
    const files = await FilesetResolver.forVisionTasks(WASM);
    return PoseLandmarker.createFromOptions(files, {
        baseOptions: { modelAssetPath: MODEL, delegate },
        runningMode: "VIDEO",
        numPoses: 6,
        minPoseDetectionConfidence: 0.5,
        minPosePresenceConfidence: 0.5,
        minTrackingConfidence: 0.5,
    });
}

function loadModel() {
    if (S.model) return Promise.resolve();
    if (!S.modelLoading) {
        S.modelLoading = (async () => {
            try {
                S.model = await makeModel("GPU");
            } catch (e) {
                console.warn("GPU model failed, using CPU", e);
                S.cpu = true;
                S.model = await makeModel("CPU");
            }
        })().catch((e) => {
            S.modelLoading = null;
            throw e;
        });
    }
    return S.modelLoading;
}

async function modelFailed(e) {
    console.warn("Pose detection failed", e);
    if (S.cpu) { status("AI model error, try reloading the page"); return; }
    S.cpu = true;
    const old = S.model;
    S.model = null;
    old?.close?.();
    status("Switching AI model to CPU…");
    try { S.model = await makeModel("CPU"); status(""); } catch (err) { console.error(err); status("AI model could not start"); }
}

/* ---------------- People tracking (same person from frame to frame) ---------------- */
function track(now, w, h) {
    const used = new Set();
    S.links = S.poses.map((lm) => {
        const c = Hit.center(lm, w, h);
        if (!c) return null;
        let best = null;
        let bestD = Infinity;
        for (const t of S.targets) {
            if (used.has(t)) continue;
            const d = Math.hypot(t.x - c.x, t.y - c.y);
            if (d < bestD && d < Math.max(c.s, t.s) * 1.6) { best = t; bestD = d; }
        }
        if (!best) {
            best = { id: S.nextId++, hp: MAX_HP, deadUntil: 0, who: -1, dist: {} };
            S.targets.push(best);
        }
        Object.assign(best, { x: c.x, y: c.y, s: c.s, seen: now, lm });
        used.add(best);
        return best;
    });
    for (const t of S.targets) {
        t.visible = used.has(t);
        if (t.deadUntil && now > t.deadUntil) { t.deadUntil = 0; t.hp = MAX_HP; }
    }
    S.targets = S.targets.filter((t) => now - t.seen < LOST_MS);
}

const label = (t) => `TARGET ${t.id}`;

/* ---------------- Who is who (online) ---------------- */
function candidates() {
    const out = [];
    O.players.forEach((p, i) => {
        if (i !== O.you && !(O.p[i] && O.p[i].gone)) out.push(i);
    });
    return out;
}

function identify(w, h) {
    const cands = candidates();
    const seen = S.targets.filter((t) => t.visible);
    if (!seen.length) return;

    // Only one other player: anyone in view is them, no colours needed
    if (cands.length <= 1) {
        for (const t of seen) t.who = cands.length ? cands[0] : -1;
        return;
    }

    // Small copy of the frame to read clothing pixels from
    const sw = Math.min(480, Math.round(160 * S.zoom));   // more pixels when scoped (far people)
    const sh = Math.max(1, Math.round((sw * h) / w));
    if (sampler.width !== sw || sampler.height !== sh) { sampler.width = sw; sampler.height = sh; }
    let img;
    try {
        sctx.drawImage(S.src, 0, 0, sw, sh);
        img = sctx.getImageData(0, 0, sw, sh);
    } catch { return; }

    const options = [];
    for (const t of seen) {
        const body = sampleBody(t.lm, img);
        t.colors = body;
        if (body.shirt) {
            for (const c of cands) {
                const d = lookDistance(body, O.players[c].look);
                if (!Number.isFinite(d)) continue;
                t.dist[c] = t.dist[c] == null ? d : t.dist[c] * 0.65 + d * 0.35;   // smooth over frames
            }
        }
        const ranked = cands.filter((c) => t.dist[c] != null).map((c) => ({ c, d: t.dist[c] })).sort((a, b) => a.d - b.d);
        t.who = -1;
        if (ranked.length && ranked[0].d < ID_MATCH && (ranked.length < 2 || ranked[1].d - ranked[0].d >= ID_MARGIN)) {
            options.push({ t, c: ranked[0].c, d: ranked[0].d });
        }
    }
    // Two people can't be the same player: closest match wins
    options.sort((a, b) => a.d - b.d);
    const taken = new Set();
    for (const o of options) {
        if (taken.has(o.c) || o.t.who >= 0) continue;
        o.t.who = o.c;
        taken.add(o.c);
    }
}

/* ---------------- Main loop ---------------- */
// Scoped: the model looks only at the zoomed centre, so far-away people are big enough to find.
// Landmarks are mapped back to full-frame coordinates, so everything else stays the same.
// A near person doesn't fit in the crop (only part of the body), so the crop is used only
// while the people seen are small; with nobody seen it alternates crop / full frame.
function detect(now, w, h) {
    const z = S.zoom;
    let crop = false;
    if (z > 1) {
        const m = Math.min(w, h);
        const big = S.targets.reduce((a, t) => (t.visible ? Math.max(a, t.s / m) : a), 0);
        crop = big ? big < FAR_SIZE : (S.cropFlip = !S.cropFlip);
    }
    if (!crop) return S.model.detectForVideo(S.src, now).landmarks || [];
    // Square crop: the model squeezes its input into a square, so a wide crop would waste it
    const cw = Math.round(Math.min(w, h) / z);
    const ch = cw;
    const x0 = (w - cw) / 2;
    const y0 = (h - ch) / 2;
    if (cropCanvas.width !== cw || cropCanvas.height !== ch) { cropCanvas.width = cw; cropCanvas.height = ch; }
    cropCtx.drawImage(S.src, x0, y0, cw, ch, 0, 0, cw, ch);
    const lms = S.model.detectForVideo(cropCanvas, now).landmarks || [];
    return lms.map((lm) => lm.map((p) => ({ x: (x0 + p.x * cw) / w, y: (y0 + p.y * ch) / h, z: p.z, visibility: p.visibility })));
}

function frame() {
    if (!S.running) return;
    requestAnimationFrame(frame);
    const now = performance.now();
    const [w, h] = srcSize();

    if (S.model && w && h && !document.hidden) {
        const isVideo = S.src === video;
        const fresh = isVideo ? video.currentTime !== S.lastFrame : now - S.posesAt > 120;
        if (fresh) {
            S.lastFrame = isVideo ? video.currentTime : now;
            try {
                S.poses = detect(now, w, h);
                S.posesAt = now;
                track(now, w, h);
                if (S.mode === "online") identify(w, h);
            } catch (e) {
                modelFailed(e);
            }
        }
    }

    if (S.trigger && S.weapon.auto) fire();
    S.aim = w && now - S.posesAt < FRESH_MS ? aimFor(S.weapon, w, h, false) : null;
    const t = S.aim && S.links[S.aim.index];
    let red = false;
    if (t) {
        if (S.mode === "online") {
            const p = t.who >= 0 ? O.p[t.who] : null;
            red = !!p && !p.deadUntil && !p.gone && isEnemy(t.who);
        } else red = !t.deadUntil;
    }
    $("crosshair").classList.toggle("on", red);
    $("scope").classList.toggle("hot", red);
    if (S.mode === "online") onlineFrame(now);
    updateCrates(now);
    draw(now, w, h);
    sway();
}

// The gun lags and tilts with the phone's movement
function sway() {
    motion.decay();
    const m = motion.st;
    const c = (v, a) => Math.max(-a, Math.min(a, v));
    gunwrap.style.translate = `${c(m.swayX, 18).toFixed(1)}px ${c(m.swayY, 14).toFixed(1)}px`;
    gunwrap.style.rotate = `${c(m.swayR, 6).toFixed(2)}deg`;
}

/* ---------------- Ammo crates ---------------- */
const rnd = (a, b) => a + Math.random() * (b - a);

function cratesOn() {
    if (!S.limited || !S.running) return false;
    if (S.mode !== "online") return true;
    const me = meP();
    return O.st === "play" && !!me && !me.deadUntil;
}

function spawnCrate(now) {
    const c = { born: now, hold: 0 };
    if (motion.st.ok) {
        // Somewhere behind or beside you: you have to turn (and walk) to find it
        c.heading = (motion.st.heading + (Math.random() < 0.5 ? -1 : 1) * rnd(60, 170) + 360) % 360;
        c.pitch = rnd(-6, 4);
    } else {
        c.fixed = true;
        c.fx = rnd(0.22, 0.78);
        c.fy = rnd(0.3, 0.55);
    }
    S.crates.push(c);
    Sound.crate();
    feed(c.fixed ? "📦 AMMO CRATE · TAP IT" : "📦 AMMO CRATE NEARBY · LOOK AROUND", "info");
}

// Where the crate is on screen (x, y) and whether it is in view
function crateScreen(c) {
    if (c.fixed) return { x: c.fx * innerWidth, y: c.fy * innerHeight, on: true };
    const land = innerWidth >= innerHeight;
    const long = FOV_LONG / S.zoom;
    const fovX = land ? long : (long * innerWidth) / innerHeight;
    const fovY = land ? (long * innerHeight) / innerWidth : long;
    const x = innerWidth / 2 + (angleDiff(motion.st.heading, c.heading) / fovX) * innerWidth;
    const y = innerHeight / 2 - ((c.pitch - motion.st.pitch) / fovY) * innerHeight;
    return { x, y, on: x > 20 && x < innerWidth - 20 && y > 60 && y < innerHeight - 60 };
}

function updateCrates(now) {
    const dt = Math.min(100, now - (S.lastTick || now));
    S.lastTick = now;
    if (!cratesOn()) return;
    if (!S.nextCrateAt) S.nextCrateAt = now + CRATE.first;
    S.crates = S.crates.filter((c) => now - c.born < CRATE.life);
    if (now >= S.nextCrateAt) {
        S.nextCrateAt = now + CRATE.every;
        if (S.crates.length < CRATE.max) spawnCrate(now);
    }
    const grab = CRATE.grab * Math.min(innerWidth, innerHeight);
    for (const c of [...S.crates]) {
        const p = crateScreen(c);
        Object.assign(c, { sx: p.x, sy: p.y, on: p.on });
        const aimed = !c.fixed && p.on && Math.hypot(p.x - innerWidth / 2, p.y - innerHeight / 2) < grab;
        c.hold = aimed ? c.hold + dt : Math.max(0, c.hold - dt * 2);
        if (c.hold >= CRATE.holdMs) collectCrate(c, now);
    }
}

function collectCrate(c, now) {
    S.crates = S.crates.filter((x) => x !== c);
    const got = [];
    for (const W of WEAPON_LIST) {
        if (!S.allowed.includes(W.id) || !W.crate) continue;
        S.reserve[W.id] = (S.reserve[W.id] || 0) + W.crate;
        got.push(W.short);
    }
    Sound.pickup();
    buzz([30, 30, 60]);
    floatText("AMMO +", now, true);
    feed(`📦 AMMO + ${got.join(" ") || "PISTOL"}`, "info");
    hud();
    if (S.ammo === 0) reload();
}

function drawCrates(now) {
    if (!cratesOn()) return;
    const cx = innerWidth / 2, cy = innerHeight / 2;
    for (const c of S.crates) {
        if (c.sx == null) continue;
        if (c.on) {
            const bob = Math.sin(now / 280) * 4;
            const sz = 46;
            const x = c.sx - sz / 2, y = c.sy - sz / 2 + bob;
            ctx.save();
            ctx.shadowColor = "rgba(255,210,63,0.9)";
            ctx.shadowBlur = 18;
            ctx.fillStyle = "#8a5a2b";
            ctx.fillRect(x, y, sz, sz);
            ctx.shadowBlur = 0;
            ctx.strokeStyle = "#ffd23f";
            ctx.lineWidth = 3;
            ctx.strokeRect(x, y, sz, sz);
            ctx.strokeStyle = "rgba(0,0,0,0.35)";
            ctx.lineWidth = 2;
            ctx.beginPath();
            ctx.moveTo(x, y); ctx.lineTo(x + sz, y + sz);
            ctx.moveTo(x + sz, y); ctx.lineTo(x, y + sz);
            ctx.stroke();
            ctx.fillStyle = "#ffd23f";
            ctx.font = "900 11px system-ui, sans-serif";
            ctx.textAlign = "center";
            ctx.fillText("AMMO", c.sx, y - 6);
            ctx.restore();
            if (c.fixed) {
                ctx.fillStyle = "#fff";
                ctx.font = "800 12px system-ui, sans-serif";
                ctx.textAlign = "center";
                ctx.fillText("TAP", c.sx, y + sz + 16);
            }
        } else {
            // Arrow at the screen edge pointing to it
            const a = Math.atan2(c.sy - cy, c.sx - cx);
            const rx = cx - 34, ry = cy - 90;
            const k = Math.min(Math.abs(rx / Math.cos(a)), Math.abs(ry / Math.sin(a)));
            const ex = cx + Math.cos(a) * k, ey = cy + Math.sin(a) * k;
            ctx.save();
            ctx.translate(ex, ey);
            ctx.rotate(a);
            ctx.fillStyle = "#ffd23f";
            ctx.beginPath();
            ctx.moveTo(16, 0); ctx.lineTo(-8, -11); ctx.lineTo(-8, 11);
            ctx.closePath();
            ctx.fill();
            ctx.restore();
            ctx.font = "18px system-ui, sans-serif";
            ctx.textAlign = "center";
            ctx.fillText("📦", ex - Math.cos(a) * 28, ey - Math.sin(a) * 28 + 6);
        }
        // Pick-up progress around the crosshair
        if (c.hold > 0) {
            ctx.beginPath();
            ctx.arc(cx, cy, 34, -Math.PI / 2, -Math.PI / 2 + (c.hold / CRATE.holdMs) * Math.PI * 2);
            ctx.strokeStyle = "#ffd23f";
            ctx.lineWidth = 5;
            ctx.stroke();
        }
    }
}

/* ---------------- Shooting ---------------- */
function canShoot() {
    if (!S.running || S.reloading) return false;
    if (S.mode !== "online") return true;
    const me = meP();
    return O.st === "play" && !!me && !me.deadUntil;
}

/*  Where does this weapon's shot land? -> { index, part, scale } or null
    - shotgun: 9 pellets (centre + ring); the person hit by most pellets,
      at the best part any pellet found
    - sniper without scope: a random point in hipSpread (only when shooting)  */
function aimFor(W, w, h, shooting) {
    const m = Math.min(w, h);
    if (W.spread) {
        const r = W.spread * m;
        const per = new Map();
        for (let i = -1; i < 8; i++) {
            const a = (i * Math.PI) / 4;
            const dx = i < 0 ? 0 : Math.cos(a) * r;
            const dy = i < 0 ? 0 : Math.sin(a) * r;
            const p = Hit.pick(S.poses, w / 2 + dx, h / 2 + dy, w, h);
            if (!p) continue;
            const best = per.get(p.index);
            if (!best) per.set(p.index, { ...p, n: 1 });
            else {
                best.n++;
                if (RANK[p.part] > RANK[best.part]) best.part = p.part;
            }
        }
        let out = null;
        for (const x of per.values()) if (!out || x.n > out.n || (x.n === out.n && x.scale > out.scale)) out = x;
        return out;
    }
    if (W.hipSpread && !S.scoped && shooting) {
        const a = Math.random() * Math.PI * 2;
        const d = Math.sqrt(Math.random()) * W.hipSpread * m;
        return Hit.pick(S.poses, w / 2 + Math.cos(a) * d, h / 2 + Math.sin(a) * d, w, h);
    }
    return Hit.pick(S.poses, w / 2, h / 2, w, h);
}
const RANK = { head: 3, body: 2, limb: 1 };

function fire() {
    if (!canShoot() || S.switching) return;
    const W = S.weapon;
    const now = performance.now();
    if (now < S.readyAt) return;                   // the last weapon fired is still cycling
    if (S.ammo <= 0) { Sound.empty(); reload(); return; }

    S.readyAt = now + W.fireDelay;
    S.ammo--;
    S.stats.shots++;
    const heavy = W.id === "shotgun" || W.id === "sniper";
    Sound.shot(W.id);
    buzz(heavy ? 70 : W.auto ? 15 : 25);
    gunwrap.classList.toggle("heavy", heavy);
    replay(gunwrap, "recoil");
    replay($("muzzle"), "on");
    replay($("crosshair"), "fire", 120);

    const [w, h] = srcSize();
    const aim = w && now - S.posesAt < FRESH_MS ? aimFor(W, w, h, true) : null;
    const target = aim ? S.links[aim.index] : null;
    if (target) {
        let mult = 1;
        let inRange = true;
        if (W.range) {
            const size = aim.scale / Math.min(w, h);      // how big the person is = how close
            if (size < W.range) inRange = false;
            else if (size < W.full) mult = 0.5;
        }
        if (!inRange) floatText("TOO FAR", now);
        else if (S.mode === "online") onlineShot(target, aim.part, mult, now);
        else if (!target.deadUntil) trainingHit(target, aim.part, mult, now);
    }

    hud();
    if (S.ammo === 0) setTimeout(reload, 300);
}

function switchWeapon(id) {
    const W = WEAPONS[id];
    if (!W || !S.running || W === S.weapon || !S.allowed.includes(id)) return;
    S.mags[S.weapon.id] = S.ammo;
    S.reloadToken++;                     // cancels a reload in progress
    S.reloading = false;
    gunwrap.classList.remove("reloading");
    setScope(false);
    S.weapon = W;
    S.ammo = S.mags[W.id] ?? W.mag;
    S.switching = true;
    const token = ++S.switchToken;
    gunwrap.classList.add("switching");
    Sound.swap();
    renderWeapons();
    hud();
    setTimeout(() => { if (token === S.switchToken) { setGun(W.id); gunwrap.classList.remove("switching"); } }, SWITCH_MS / 2);
    setTimeout(() => { if (token === S.switchToken) { S.switching = false; hud(); } }, SWITCH_MS);
}

function nextWeapon() {
    const i = S.allowed.indexOf(S.weapon.id);
    switchWeapon(S.allowed[(i + 1) % S.allowed.length]);
}

function setScope(on) {
    on = !!on && !!S.weapon.zoom && S.running && !S.reloading;
    if (on === S.scoped) return;
    S.scoped = on;
    S.zoom = on ? S.weapon.zoom : 1;
    document.body.classList.toggle("scoped", on);
    $("scope").hidden = !on;
    $("stage").style.setProperty("--zoom", S.zoom);
    $("scopeBtn").classList.toggle("on", on);
    Sound.scope();
}

function floatText(text, now, head = false) {
    S.floats.push({ text, head, born: now, x: innerWidth / 2 + (Math.random() * 50 - 25), y: innerHeight / 2 - 28 });
}

// Hit marker, sound, vibration and the floating number
function hitFx(part, dmg, killed, now) {
    const head = part === "head";
    const marker = $("hitmarker");
    marker.classList.toggle("head", head && !killed);
    marker.classList.toggle("kill", killed);
    replay(marker, "show");
    if (head) Sound.head(); else Sound.hit();
    buzz(head ? [20, 40, 60] : 40);
    floatText(head ? `${dmg} HEADSHOT` : String(dmg), now, head);
}

function trainingHit(t, part, mult, now) {
    const head = part === "head";
    const dmg = damage(S.weapon.id, part, mult);
    t.hp = Math.max(0, t.hp - dmg);
    S.stats.hits++;
    S.stats.score += 10;
    if (head) S.stats.heads++;
    const killed = t.hp <= 0;
    hitFx(part, dmg, killed, now);
    if (killed) {
        t.deadUntil = now + TRAIN_RESPAWN_MS;
        S.stats.kills++;
        S.stats.score += 100 + (head ? 50 : 0);
        Sound.kill();
        setTimeout(() => buzz([60, 40, 140]), 60);
        feed(`ELIMINATED ${label(t)} · ${S.weapon.name}${head ? " · HEADSHOT" : ""}`);
        snapPhoto(label(t), head);
    }
}

// Online: show the hit straight away, the host confirms damage and kills
function onlineShot(t, part, mult, now) {
    if (t.who < 0) {
        // Not recognised: could be a bystander, so the shot doesn't count
        Sound.unknown();
        floatText("NOT RECOGNISED", now);
        return;
    }
    if (!isEnemy(t.who)) {
        Sound.unknown();
        floatText("TEAMMATE", now);
        return;
    }
    const p = O.p[t.who];
    if (!p || p.gone || p.deadUntil) return;
    if (p.shieldUntil > now) {
        Sound.shield();
        floatText("SHIELD", now);
        return;
    }
    S.stats.hits++;
    if (part === "head") S.stats.heads++;
    hitFx(part, damage(S.weapon.id, part, mult), false, now);
    net.sendHit(t.who, part, S.weapon.id, mult);
}

const reserveOf = (id) => (S.limited ? S.reserve[id] ?? 0 : Infinity);

function resetAmmo() {
    S.reserve = Object.fromEntries(WEAPON_LIST.map((W) => [W.id, W.reserve]));
    S.mags = {};
    S.ammo = S.weapon.mag;
}

function noAmmo() {
    const now = performance.now();
    if (now - S.noAmmoAt < 1200) return;
    S.noAmmoAt = now;
    Sound.empty();
    floatText("NO AMMO · FIND A CRATE 📦", now);
}

function reload() {
    const W = S.weapon;
    if (!S.running || S.reloading || S.switching || S.ammo === W.mag) return;
    if (reserveOf(W.id) <= 0) { noAmmo(); return; }
    setScope(false);
    S.reloading = true;
    const token = ++S.reloadToken;
    Sound.reload(W.reloadMs);
    gunwrap.classList.add("reloading");
    hud();
    setTimeout(() => {
        if (token !== S.reloadToken) return;     // weapon was switched meanwhile
        const take = Math.min(W.mag - S.ammo, reserveOf(W.id));
        S.ammo += take;
        if (S.limited) S.reserve[W.id] -= take;
        S.reloading = false;
        gunwrap.classList.remove("reloading");
        hud();
    }, W.reloadMs);
}

// Restart a CSS animation class
function replay(el, cls, ms) {
    el.classList.remove(cls);
    void el.offsetWidth;
    el.classList.add(cls);
    if (ms) setTimeout(() => el.classList.remove(cls), ms);
}

/* ---------------- Online: what the host tells us ---------------- */
function applyState(s) {
    const now = performance.now();
    O.st = s.st;
    O.goal = s.goal || O.goal;
    O.winner = s.winner;
    O.winTeam = s.winTeam ?? -1;
    O.countUntil = s.st === "count" ? now + (s.count || 0) : 0;
    O.p = (s.p || []).slice(0, 6).map((p) => ({
        hp: p.hp,
        k: p.k,
        d: p.d,
        gone: !!p.gone,
        deadUntil: p.dead ? now + p.dead : 0,
        shieldUntil: p.shield ? now + p.shield : 0,
    }));
    if (!S.running) return;
    hud();
    if (O.st === "over") showResult(); else $("result").hidden = true;
}

function onEvent(ev) {
    if (!S.running) return;
    const now = performance.now();
    const by = nameOf(ev.by);
    const to = nameOf(ev.to);
    if (ev.k === "hit" && ev.to === O.you) {
        replay($("hurt"), "on");
        Sound.hurt();
        buzz(ev.part === "head" ? [120, 40, 120] : 90);
    } else if (ev.k === "kill") {
        const head = ev.part === "head";
        const mine = ev.by === O.you;
        const wn = WEAPONS[ev.w] ? ` · ${WEAPONS[ev.w].name}` : "";
        feed(`${by} ➜ ${to}${wn}${head ? " · HEADSHOT" : ""}`, mine ? "" : "bad");
        if (mine) {
            S.stats.kills++;
            const marker = $("hitmarker");
            marker.classList.remove("head");
            marker.classList.add("kill");
            replay(marker, "show");
            Sound.kill();
            setTimeout(() => buzz([60, 40, 140]), 60);
            snapPhoto(to, head);
        } else if (ev.to === O.you) {
            Sound.dead();
            $("deathBy").textContent = `by ${by}${head ? " · HEADSHOT" : ""}`;
        }
    } else if (ev.k === "respawn" && ev.who === O.you) {
        feed("RESPAWNED · SHIELD 1.5s", "info");
        resetAmmo();
        hud();
    } else if (ev.k === "left") {
        feed(`${nameOf(ev.who)} LEFT`, "info");
    } else if (ev.k === "go") {
        showCountdown("FIGHT!", true);
        Sound.beep(true);
        setTimeout(() => showCountdown(""), 900);
    } else if (ev.k === "shield" && ev.by === O.you) {
        floatText("SHIELD", now);
    } else if (ev.k === "friendly" && ev.by === O.you) {
        floatText("TEAMMATE", now);
    }
}

let lastBeep = 0;
function onlineFrame(now) {
    // 3-2-1 before the match
    if (O.st === "count" && O.countUntil) {
        const n = Math.ceil((O.countUntil - now) / 1000);
        if (n > 0) {
            showCountdown(String(n));
            if (n !== lastBeep) { lastBeep = n; Sound.beep(false); }
        }
    } else lastBeep = 0;

    // Death screen while waiting to respawn
    const me = meP();
    const dead = O.st === "play" && me && me.deadUntil > now;
    $("death").hidden = !dead;
    if (dead) $("deathCount").textContent = Math.max(1, Math.ceil((me.deadUntil - now) / 1000));
}

function showCountdown(text, go = false) {
    const el = $("countdown");
    el.textContent = text;
    el.hidden = !text;
    el.classList.toggle("go", go);
}

// Players sorted by kills (then fewer deaths)
function ranking() {
    return O.players
        .map((pl, i) => ({ i, name: pl.name, look: pl.look, team: pl.team || 0, ...(O.p[i] || { k: 0, d: 0 }) }))
        .sort((a, b) => a.gone - b.gone || (isTeams() ? a.team - b.team : 0) || b.k - a.k || a.d - b.d);
}

function lookDots(look) {
    const s = document.createElement("span");
    s.className = "look";
    for (const part of [look && look.shirt, look && look.pants]) {
        const i = document.createElement("i");
        if (part) i.style.background = part.hex; else i.className = "none";
        s.append(i);
    }
    return s;
}

function showResult() {
    const teams = isTeams() && O.winTeam >= 0;
    const won = teams ? O.winTeam === teamOf(O.you) : O.winner === O.you;
    const r = $("result");
    r.classList.toggle("win", won);
    r.classList.toggle("lose", !won);
    if (teams) {
        const ts = teamScores();
        $("resTitle").textContent = won ? "VICTORY" : "DEFEAT";
        $("resScore").textContent = `${TEAMS[O.winTeam]} TEAM WINS · ${TEAMS[0]} ${ts[0]} – ${ts[1]} ${TEAMS[1]}`;
    } else {
        $("resTitle").textContent = won ? "VICTORY" : `${nameOf(O.winner).toUpperCase()} WINS`;
        $("resScore").textContent = `First to ${O.goal} kills`;
    }
    const list = $("resBoard");
    list.innerHTML = "";
    ranking().forEach((p, n) => {
        const li = document.createElement("li");
        li.className = [p.i === O.you ? "me" : "", isTeams() ? `t${p.team}` : ""].join(" ").trim();
        const name = document.createElement("span");
        name.textContent = `${n + 1}. ${p.name}${p.gone ? " (left)" : ""}`;
        const score = document.createElement("b");
        score.textContent = `${p.k} / ${p.d}`;
        li.append(lookDots(p.look), name, score);
        list.append(li);
    });
    const isHost = net.role === "host";
    $("againBtn").hidden = !isHost;
    $("settingsBtn").hidden = !isHost;
    $("resWait").hidden = isHost;
    $("death").hidden = true;
    r.hidden = false;
}

/* ---------------- Drawing ---------------- */
function resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(innerWidth * dpr);
    canvas.height = Math.round(innerHeight * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}

// Source pixels -> screen pixels (matches object-fit: cover, centred)
function viewOf(w, h) {
    const k = Math.max(innerWidth / w, innerHeight / h) * S.zoom;   // scope zoom is centred too
    return { k, ox: (innerWidth - w * k) / 2, oy: (innerHeight - h * k) / 2 };
}
const toScreen = (v, x, y) => ({ x: v.ox + x * v.k, y: v.oy + y * v.k });

function draw(now, w, h) {
    ctx.clearRect(0, 0, innerWidth, innerHeight);
    if (!w || !h) return;
    const v = viewOf(w, h);

    for (const t of S.targets) {
        if (!t.visible) continue;
        if (S.skeleton) drawSkeleton(t.lm, v, w, h);
        const tag = Hit.tagPoint(t.lm, w, h);
        if (!tag) continue;
        const p = toScreen(v, tag.x, tag.y);
        if (S.mode === "online") {
            const pl = t.who >= 0 ? O.p[t.who] : null;
            if (pl) {
                const look = O.players[t.who].look;
                const ally = !isEnemy(t.who);
                const label = `${nameOf(t.who).toUpperCase()}${ally ? " · ALLY" : ""}`;
                drawTag(p.x, p.y, label, pl.hp, pl.deadUntil, pl.shieldUntil > now, now, look && look.shirt && look.shirt.hex, isTeams() ? TEAM_COLORS[teamOf(t.who)] : null);
            } else {
                drawUnknown(p.x, p.y);
            }
        } else {
            drawTag(p.x, p.y, label(t), t.hp, t.deadUntil, false, now);
        }
    }

    // Shotgun spread / unscoped sniper inaccuracy
    const W = S.weapon;
    const spread = W.spread || (W.hipSpread && !S.scoped ? W.hipSpread : 0);
    if (spread) {
        ctx.beginPath();
        ctx.arc(innerWidth / 2, innerHeight / 2, spread * Math.min(w, h) * v.k, 0, Math.PI * 2);
        ctx.lineWidth = 1.5;
        ctx.strokeStyle = "rgba(255,255,255,0.45)";
        ctx.setLineDash(W.hipSpread ? [5, 6] : []);
        ctx.stroke();
        ctx.setLineDash([]);
    }

    drawCrates(now);

    S.floats = S.floats.filter((f) => now - f.born < 800);
    ctx.textAlign = "center";
    for (const f of S.floats) {
        const a = 1 - (now - f.born) / 800;
        ctx.globalAlpha = a;
        ctx.font = `900 ${f.head ? 22 : 19}px system-ui, sans-serif`;
        ctx.lineWidth = 4;
        ctx.strokeStyle = "rgba(0,0,0,0.7)";
        ctx.fillStyle = f.head ? "#ffd23f" : "#ffffff";
        const y = f.y - (1 - a) * 44;
        ctx.strokeText(f.text, f.x, y);
        ctx.fillText(f.text, f.x, y);
    }
    ctx.globalAlpha = 1;
}

const clampTag = (x, y, W) => [Math.max(W / 2 + 6, Math.min(innerWidth - W / 2 - 6, x)), Math.max(70, Math.min(innerHeight - 60, y))];

function drawTag(x, y, name, hp, deadUntil, shield, now, swatch, color) {
    const W = 112;
    [x, y] = clampTag(x, y, W);
    const dead = deadUntil > now;

    ctx.textAlign = "center";
    ctx.font = "800 13px system-ui, sans-serif";
    ctx.lineWidth = 3;
    ctx.strokeStyle = "rgba(0,0,0,0.75)";
    ctx.fillStyle = dead ? "#ff6b6b" : shield ? "#7dd3fc" : color || "#ffffff";
    const text = dead ? `ELIMINATED · ${Math.ceil((deadUntil - now) / 1000)}` : shield ? `🛡 ${name}` : name;
    ctx.strokeText(text, x, y - 8);
    ctx.fillText(text, x, y - 8);

    if (dead) return;
    ctx.fillStyle = "rgba(0,0,0,0.6)";
    ctx.fillRect(x - W / 2, y - 2, W, 8);
    const f = hp / MAX_HP;
    ctx.fillStyle = f > 0.5 ? "#4ade80" : f > 0.25 ? "#ffd23f" : "#ff3b3b";
    ctx.fillRect(x - W / 2 + 1, y - 1, (W - 2) * f, 6);
    if (swatch) {
        ctx.fillStyle = swatch;
        ctx.strokeStyle = "rgba(255,255,255,0.8)";
        ctx.lineWidth = 1.5;
        ctx.fillRect(x - W / 2 - 12, y - 3, 9, 10);
        ctx.strokeRect(x - W / 2 - 12, y - 3, 9, 10);
    }
}

function drawUnknown(x, y) {
    [x, y] = clampTag(x, y, 40);
    ctx.textAlign = "center";
    ctx.font = "900 16px system-ui, sans-serif";
    ctx.lineWidth = 3;
    ctx.strokeStyle = "rgba(0,0,0,0.75)";
    ctx.fillStyle = "rgba(220,220,220,0.85)";
    ctx.strokeText("?", x, y - 4);
    ctx.fillText("?", x, y - 4);
}

function drawSkeleton(lm, v, w, h) {
    const pts = lm.map((p) => ({ ...toScreen(v, p.x * w, p.y * h), ok: (p.visibility ?? 1) > 0.35 }));
    ctx.lineWidth = 3;
    ctx.strokeStyle = "rgba(80, 220, 255, 0.85)";
    ctx.beginPath();
    for (const [a, b] of BONES) {
        if (!pts[a].ok || !pts[b].ok) continue;
        ctx.moveTo(pts[a].x, pts[a].y);
        ctx.lineTo(pts[b].x, pts[b].y);
    }
    ctx.stroke();
    ctx.fillStyle = "#fff";
    for (const p of pts) if (p.ok) ctx.fillRect(p.x - 2, p.y - 2, 4, 4);
}

/* ---------------- Kill photos ---------------- */
function snapPhoto(victim, head) {
    const [w, h] = srcSize();
    if (!w || !h) return;
    const W = 720;
    const H = Math.round((W * innerHeight) / innerWidth);
    const c = document.createElement("canvas");
    c.width = W;
    c.height = H;
    const g = c.getContext("2d");

    // Same crop the player sees on screen
    const aspect = W / H;
    let cw = w, ch = h;
    if (w / h > aspect) cw = h * aspect; else ch = w / aspect;
    cw /= S.zoom;
    ch /= S.zoom;
    try {
        g.drawImage(S.src, (w - cw) / 2, (h - ch) / 2, cw, ch, 0, 0, W, H);
    } catch { return; }

    const grad = g.createLinearGradient(0, H * 0.6, 0, H);
    grad.addColorStop(0, "rgba(120,0,0,0)");
    grad.addColorStop(1, "rgba(120,0,0,0.75)");
    g.fillStyle = grad;
    g.fillRect(0, 0, W, H);

    g.strokeStyle = "#ff3b3b";
    g.lineWidth = 3;
    g.beginPath();
    g.arc(W / 2, H / 2, 22, 0, Math.PI * 2);
    g.moveTo(W / 2 - 34, H / 2); g.lineTo(W / 2 + 34, H / 2);
    g.moveTo(W / 2, H / 2 - 34); g.lineTo(W / 2, H / 2 + 34);
    g.stroke();

    const time = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    g.fillStyle = "#fff";
    g.textAlign = "left";
    g.font = "900 44px system-ui, sans-serif";
    g.fillText("ELIMINATED", 28, H - 78);
    g.font = "700 22px system-ui, sans-serif";
    g.fillText(`${String(victim).toUpperCase()}${head ? " · HEADSHOT" : ""}`, 28, H - 46);
    g.globalAlpha = 0.8;
    g.fillText(`by ${S.name} · ${S.weapon.name} · ${time} · STRIKE ZONE AR`, 28, H - 18);
    g.globalAlpha = 1;

    let url;
    try { url = c.toDataURL("image/jpeg", 0.82); } catch { return; }   // remote source without CORS
    S.photos.unshift({ url, n: S.photos.length + 1 });
    S.photos.length = Math.min(S.photos.length, MAX_PHOTOS);
    $("photoCount").textContent = S.photos.length;
    replay($("photosBtn"), "active", 1500);
}

function openGallery() {
    const box = $("photos");
    box.innerHTML = "";
    if (!S.photos.length) {
        const p = document.createElement("p");
        p.textContent = "No kills yet. Every elimination saves a photo here.";
        box.append(p);
    }
    for (const ph of S.photos) {
        const a = document.createElement("a");
        a.href = ph.url;
        a.download = `strike-zone-kill-${ph.n}.jpg`;
        const img = document.createElement("img");
        img.src = ph.url;
        img.alt = `Kill ${ph.n}`;
        a.append(img);
        box.append(a);
    }
    $("gallery").hidden = false;
}

/* ---------------- Gun pictures (seen from behind) ---------------- */
const GUN_DEFS = `<defs><linearGradient id="slide" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="#3b414a" /><stop offset="1" stop-color="#1d2127" /></linearGradient></defs>`;
const GUN_SVG = {
    pistol: $("gun").innerHTML,
    smg: `${GUN_DEFS}
        <rect x="84" y="8" width="32" height="44" rx="5" fill="#15181d" />
        <circle cx="100" cy="20" r="7" fill="#060708" />
        <polygon points="66,48 134,48 146,140 54,140" fill="url(#slide)" />
        <rect x="92" y="34" width="16" height="14" rx="2" fill="#15181d" />
        <circle cx="100" cy="40" r="2.4" fill="#ffd23f" />
        <rect x="72" y="58" width="56" height="6" rx="2" fill="#4a515c" />
        <rect x="140" y="78" width="22" height="64" rx="4" fill="#2a2f36" transform="rotate(14 151 110)" />
        <polygon points="56,138 144,138 158,240 42,240" fill="#16191e" />
        <path d="M64 160 H136 M62 180 H138 M60 200 H140" stroke="#262b33" stroke-width="4" />`,
    shotgun: `${GUN_DEFS}
        <rect x="78" y="2" width="44" height="74" rx="8" fill="#1a1d22" />
        <circle cx="100" cy="18" r="12" fill="#060708" />
        <circle cx="100" cy="46" r="9" fill="#0c0e11" />
        <rect x="70" y="68" width="60" height="36" rx="7" fill="#6b4a35" />
        <path d="M76 78 H124 M76 86 H124 M76 94 H124" stroke="#4f3526" stroke-width="3" />
        <polygon points="58,100 142,100 154,172 46,172" fill="url(#slide)" />
        <circle cx="100" cy="106" r="3.2" fill="#ffd23f" />
        <polygon points="46,170 154,170 168,240 32,240" fill="#5a3d2b" />`,
    sniper: `${GUN_DEFS}
        <rect x="94" y="0" width="12" height="86" rx="3" fill="#15181d" />
        <polygon points="68,84 132,84 142,152 58,152" fill="url(#slide)" />
        <circle cx="100" cy="112" r="30" fill="#0d0f12" stroke="#2a2f36" stroke-width="6" />
        <circle cx="100" cy="112" r="17" fill="#1f4a6b" opacity="0.85" />
        <circle cx="93" cy="105" r="5" fill="#9fd3ff" opacity="0.5" />
        <polygon points="54,150 146,150 162,240 38,240" fill="#3a4a2f" />
        <path d="M60 176 H140 M58 196 H142" stroke="#2e3b25" stroke-width="4" />`,
};
function setGun(id) { $("gun").innerHTML = GUN_SVG[id] || GUN_SVG.pistol; }

function renderWeapons() {
    const box = $("weapons");
    if (!box.children.length) {
        for (const W of WEAPON_LIST) {
            const b = document.createElement("button");
            b.dataset.w = W.id;
            b.textContent = W.short;
            b.title = `${W.name} (${W.key})`;
            b.addEventListener("click", () => switchWeapon(W.id));
            box.append(b);
        }
    }
    for (const b of box.children) {
        b.classList.toggle("on", b.dataset.w === S.weapon.id);
        b.hidden = !S.allowed.includes(b.dataset.w);
    }
    box.hidden = S.allowed.length < 2;          // nothing to switch to
}

/* ---------------- HUD ---------------- */
function hud() {
    $("ammo").textContent = S.ammo;
    $("ammo").parentElement.classList.toggle("low", S.ammo <= 3);
    $("reloadBtn").textContent = S.switching ? "SWITCHING…" : S.reloading ? "RELOADING…" : "RELOAD";
    $("reloadBtn").classList.toggle("busy", S.reloading || S.switching);
    $("wname").textContent = S.weapon.name;
    const spare = reserveOf(S.weapon.id);
    $("mag").textContent = spare === Infinity ? "∞" : spare;
    $("mag").classList.toggle("none", spare === 0);
    $("scopeBtn").hidden = !S.weapon.zoom;

    if (S.mode === "online") {
        const me = meP() || { hp: MAX_HP, k: 0 };
        const rank = ranking();
        if (isTeams()) {
            const ts = teamScores();
            $("sbMe").textContent = `${TEAMS[0]} ${ts[0]}`;
            $("sbScore").textContent = `· ${O.goal} ·`;
            $("sbOpp").textContent = `${ts[1]} ${TEAMS[1]}`;
        } else {
            $("sbMe").textContent = `YOU ${me.k}`;
            $("sbScore").textContent = `#${rank.findIndex((p) => p.i === O.you) + 1}`;
            $("sbOpp").textContent = `FIRST TO ${O.goal}`;
        }
        $("sbMe").className = isTeams() ? "t0" : "";
        $("sbOpp").className = isTeams() ? "t1" : "";
        const f = me.hp / MAX_HP;
        $("hpFill").style.width = `${f * 100}%`;
        $("hpFill").style.background = f > 0.5 ? "#4ade80" : f > 0.25 ? "#ffd23f" : "#ff3b3b";
        $("hpText").textContent = me.hp;

        const board = $("board");
        board.innerHTML = "";
        const now = performance.now();
        for (const p of rank) {
            const li = document.createElement("li");
            li.className = [p.i === O.you ? "me" : "", p.gone ? "gone" : p.deadUntil > now ? "dead" : "", isTeams() ? `t${p.team}` : ""].join(" ").trim();
            const name = document.createElement("span");
            name.textContent = `${p.deadUntil > now ? "☠ " : ""}${p.name}`;
            const k = document.createElement("b");
            k.textContent = p.k;
            li.append(lookDots(p.look), name, k);
            board.append(li);
        }
        return;
    }
    const st = S.stats;
    $("score").textContent = st.score;
    $("kills").textContent = st.kills;
    $("acc").textContent = st.shots ? `${Math.round((st.hits / st.shots) * 100)}%` : "0%";
    $("hs").textContent = st.hits ? `${Math.round((st.heads / st.hits) * 100)}%` : "0%";
}

function status(text) { $("status").textContent = text; }

function feed(text, kind = "") {
    const box = $("feed");
    const d = document.createElement("div");
    d.textContent = text;
    if (kind) d.className = kind;
    box.prepend(d);
    while (box.children.length > 3) box.lastChild.remove();
    setTimeout(() => d.remove(), 3200);
}

/* ---------------- Screens ---------------- */
function showPanel(id) {
    for (const p of ["menu", "room", "scan", "trigger"]) $(p).hidden = p !== id;
}
function menuMsg(text) { $("menuMsg").textContent = text; }
function roomMsg(text) { $("roomMsg").textContent = text; }
function setMenuBusy(busy, text = "") {
    for (const b of ["createBtn", "joinBtn", "trainBtn"]) $(b).disabled = busy;
    if (busy) menuMsg(text);
}

function readName() {
    S.name = ($("nameInput").value.trim() || "Player").slice(0, 16);
    localStorage.setItem("sz-name", S.name);
    return S.name;
}

async function enterStage(mode, allowed = ALL_IDS, opts = {}) {
    S.mode = mode;
    const first = WEAPONS[allowed.includes("pistol") ? "pistol" : allowed[0]];
    Object.assign(S, {
        running: true, targets: [], links: [], poses: [], nextId: 1, aim: null, allowed,
        weapon: first, mags: {}, ammo: first.mag, switching: false, trigger: false,
        reloading: false, floats: [], stats: { shots: 0, hits: 0, heads: 0, kills: 0, score: 0 },
    });
    S.limited = mode === "training" || opts.ammo === "limited";
    S.crates = [];
    S.nextCrateAt = 0;
    resetAmmo();
    S.reloadToken++;
    S.switchToken++;
    gunwrap.classList.remove("reloading", "switching");
    setGun(first.id);
    renderWeapons();
    renderTrigBadge();
    const online = mode === "online";
    document.body.classList.add("playing");
    document.body.classList.toggle("online", online);
    $("scorebar").hidden = !online;
    $("hpbox").hidden = !online;
    $("board").hidden = !online;
    $("result").hidden = true;
    $("death").hidden = true;
    showCountdown("");
    $("pname").textContent = S.name.toUpperCase();
    resize();
    hud();
    try { S.wake = await navigator.wakeLock?.request("screen"); } catch { /* optional */ }
    requestAnimationFrame(frame);
    if (!S.model) {
        status("Loading AI model…");
        loadModel()
            .then(() => { status(""); if (!online) feed("READY · AIM AT A PERSON", "info"); })
            .catch((e) => { console.error(e); status("AI model could not load. Check your internet and reload."); });
    }
}

function leaveStage() {
    setScope(false);
    S.trigger = false;
    S.running = false;
    S.wake?.release?.();
    S.wake = null;
    document.body.classList.remove("playing", "online");
    $("result").hidden = true;
    $("death").hidden = true;
}

function backToMenu(text = "") {
    leaveStage();
    stopSource();
    showPanel("menu");
    setMenuBusy(false);
    menuMsg(text);
}

/* ---------------- My clothes (look) ---------------- */
function saveLook() {
    localStorage.setItem("sz-look", JSON.stringify(S.look));
    if (net.role) net.setLook(S.look);
}

function loadLook() {
    try {
        const l = JSON.parse(localStorage.getItem("sz-look") || "null");
        if (l && typeof l === "object") S.look = { shirt: l.shirt || null, pants: l.pants || null };
    } catch { /* ignore */ }
}

function renderSwatches() {
    const make = (box, list, part) => {
        box.innerHTML = "";
        const cur = S.look[part];
        if (part === "shirt" && cur && cur.scanned) {
            const b = document.createElement("button");
            b.className = "scanned on";
            b.style.setProperty("--sc", cur.hex);
            b.textContent = "SCANNED";
            b.title = "Your scanned shirt colour";
            box.append(b);
        }
        for (const c of list) {
            const b = document.createElement("button");
            b.title = c.name;
            b.dataset.id = c.id;
            if (!c.hex) { b.className = "any"; b.textContent = "ANY"; } else b.style.background = c.hex;
            const on = c.hex ? cur && !cur.scanned && cur.id === c.id : !cur;
            if (on) b.classList.add("on");
            b.addEventListener("click", () => {
                S.look[part] = c.hex ? { ...fromHex(c.hex), id: c.id } : null;
                saveLook();
                renderSwatches();
            });
            box.append(b);
        }
    };
    make($("shirtSw"), SHIRTS, "shirt");
    make($("pantsSw"), PANTS, "pants");
}

/* ---------------- Selfie shirt scan ---------------- */
const scanCam = $("scanCam");
let scanStream = null;
let scanning = false;

function stopScan() {
    scanning = false;
    scanStream?.getTracks().forEach((t) => t.stop());
    scanStream = null;
    scanCam.srcObject = null;
}

async function scanShirt() {
    if (scanning) return;
    scanning = true;
    $("scanMsg").textContent = "";
    $("scanCount").textContent = "";
    showPanel("scan");
    try {
        $("scanCount").textContent = "…";
        await loadModel();
        // Most phones can't run both cameras at once: pause the back camera
        stopSource();
        if (testSrc) {
            scanCam.srcObject = null;
            scanCam.poster = testIsImage ? testSrc : "";
        } else {
            scanStream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: "user", width: { ideal: 640 } } });
            scanCam.srcObject = scanStream;
            await scanCam.play();
        }
        for (let n = 3; n > 0 && scanning; n--) {
            $("scanCount").textContent = n;
            Sound.beep(false);
            await new Promise((r) => setTimeout(r, 900));
        }
        if (!scanning) return;
        $("scanCount").textContent = "";

        let frameSrc = scanCam;
        if (testSrc && testIsImage) {
            frameSrc = new Image();
            frameSrc.crossOrigin = "anonymous";
            frameSrc.src = testSrc;
            await frameSrc.decode();
        }
        const w = frameSrc.videoWidth || frameSrc.naturalWidth;
        const h = frameSrc.videoHeight || frameSrc.naturalHeight;
        const r = S.model.detectForVideo(frameSrc, performance.now());
        const lm = (r.landmarks || [])[0];
        const cw = 160, ch = Math.round((160 * h) / w);
        const c = document.createElement("canvas");
        c.width = cw;
        c.height = ch;
        const g = c.getContext("2d", { willReadFrequently: true });
        g.drawImage(frameSrc, 0, 0, cw, ch);
        const body = lm ? sampleBody(lm, g.getImageData(0, 0, cw, ch)) : null;
        if (!body || !body.shirt) {
            Sound.unknown();
            $("scanMsg").textContent = "Couldn't see your shoulders and chest. Hold the phone further away and try again.";
            $("scanCount").textContent = "↻";
            scanning = false;
            return;
        }
        S.look.shirt = { lab: body.shirt.lab, hex: body.shirt.hex, scanned: true };
        saveLook();
        renderSwatches();
        Sound.beep(true);
        stopScan();
        showPanel("room");
        roomMsg("Shirt colour scanned ✓");
    } catch (e) {
        console.error(e);
        $("scanMsg").textContent = e.name === "NotAllowedError" ? "Front camera permission was blocked." : `Scan failed (${e.name || e.message}).`;
        scanning = false;
    } finally {
        if (!scanning) {
            scanStream?.getTracks().forEach((t) => t.stop());
            scanStream = null;
        }
        // Back camera on again for the match
        const err = await prepareSource();
        if (err) roomMsg(err);
    }
}

/* ---------------- Motion: tilt gestures, gun sway, compass ---------------- */
const motion = makeMotion({
    active: () => S.running && !S.switching,
    onFlick() { if (S.ammo < S.weapon.mag) { reload(); floatText("RELOAD", performance.now()); } },
    onTwist() { if (S.allowed.length > 1) nextWeapon(); },
});
motion.request().catch(() => { /* iPhone: asked again on the first tap */ });

function renderMotionRows() {
    const on = motion.st.gestures;
    for (const row of document.querySelectorAll("[data-motion]")) {
        row.classList.toggle("on", on);
        row.querySelector(".motionState").textContent = on
            ? "On · flick phone down = reload, twist = next weapon"
            : "Off · flick phone down = reload, twist = next weapon";
    }
}

/* ---------------- Bluetooth trigger ---------------- */
const trig = makeTrigger({
    active: () => S.running,
    onFire(down) {
        S.trigger = down;
        if (down) { fire(); flashBadge(); }
    },
    onAlt(action) {
        if (action === "scope") setScope(!S.scoped);
        else if (action === "next") nextWeapon();
        else reload();
        flashBadge();
    },
    onLearn(slot) {
        clearTimeout(helpTimer);
        if (slot) { Sound.beep(true); buzz(40); showTView("ready"); }
        else showTView(trig.cfg.fire ? "ready" : "connect");      // Escape while listening
        renderTrigRows();
    },
    onTest(slot) {
        const pad = $("padTest");
        $("readySub").textContent = slot === "fire" ? "BANG! 💥" : `✓ ${altName()}`;
        replay(pad, "hit");
        clearTimeout(testTimer);
        testTimer = setTimeout(() => { $("readySub").textContent = "✓ shoot button"; }, 700);
        if (slot === "fire") Sound.shot("pistol"); else Sound.swap();
        buzz(30);
    },
    onPad() { renderTrigRows(); renderTrigBadge(); },
});

let trigReturn = "menu";
let helpTimer = 0;
let testTimer = 0;
let tView = "connect";
const altName = () => (ALT_ACTIONS.find((a) => a.id === trig.cfg.altAction) || ALT_ACTIONS[0]).name;

// One step on screen at a time: connect -> press -> ready
function showTView(view) {
    tView = view;
    for (const v of document.querySelectorAll("#trigger .tview")) v.hidden = v.dataset.view !== view;
    $("tStep").textContent = `${{ connect: 1, press: 2, ready: 3 }[view]} / 3`;
    if (view === "ready") renderReady();
}

function startListening(slot) {
    trig.learn(slot);
    $("pressTitle").textContent = slot === "fire" ? "Press the button on your remote" : "Press the second button";
    $("pressSub").textContent = slot === "fire" ? "The one you want to shoot with." : `It will do: ${altName()}.`;
    $("pressTip").hidden = true;
    showTView("press");
    clearTimeout(helpTimer);
    helpTimer = setTimeout(() => { if (trig.learning === slot) $("pressTip").hidden = false; }, 8000);
}

function renderReady() {
    const { fire, alt } = trig.cfg;
    $("readyKey").textContent = bindingLabel(fire);
    $("readySub").textContent = "✓ shoot button";
    $("altState").textContent = alt ? `${bindingLabel(alt)} → ${altName()}` : "Not set";
    $("altState").classList.toggle("none", !alt);
    $("altSet").textContent = alt ? "Change second button" : "Set second button";
    $("clearAlt").hidden = !alt;
    const seg = $("altSeg");
    if (!seg.children.length) {
        for (const a of ALT_ACTIONS) {
            const b = document.createElement("button");
            b.dataset.a = a.id;
            b.textContent = a.name;
            b.addEventListener("click", () => { trig.setAltAction(a.id); renderReady(); renderTrigRows(); });
            seg.append(b);
        }
    }
    for (const b of seg.children) b.classList.toggle("on", b.dataset.a === trig.cfg.altAction);
}

function openTrigger() {
    Sound.init();
    trigReturn = net.role ? "room" : "menu";
    showPanel("trigger");
    $("trigMore").open = false;
    trig.setTesting(true);
    showTView(trig.cfg.fire ? "ready" : "connect");
}

function closeTrigger() {
    clearTimeout(helpTimer);
    trig.setTesting(false);
    showPanel(trigReturn);
    if (trigReturn === "room" && lastRoom) renderRoom(lastRoom);
    renderTrigRows();
}

function trigBack() {
    if (tView === "press") {
        trig.stopLearning();
        clearTimeout(helpTimer);
        showTView(trig.cfg.fire ? "ready" : "connect");
    } else closeTrigger();
}

function renderTrigRows() {
    const { fire, alt } = trig.cfg;
    const text = fire
        ? `${bindingLabel(fire)} shoots${alt ? ` · ${bindingLabel(alt)}: ${altName()}` : ""}`
        : trig.padName() ? "Controller connected · RT shoots · tap to set up" : "Not set · tap to set up";
    for (const row of document.querySelectorAll("[data-open-trigger]")) {
        row.classList.toggle("set", !!fire);
        row.querySelector(".trigState").textContent = text;
    }
}

function renderTrigBadge() {
    $("trigBadge").hidden = !(trig.cfg.fire || trig.padName());
}

function flashBadge() { replay($("trigBadge"), "flash", 120); }

/* ---------------- Online room ---------------- */
let lastRoom = null;

const net = makeNet({
    onRoom(r) {
        // O.players stays as it was at match start: slots must not shift if someone leaves
        lastRoom = r;
        setMenuBusy(false);
        menuMsg("");
        renderRoom(r);
        if (!S.running && $("scan").hidden && $("trigger").hidden) showPanel("room");
    },
    onLobby() {
        leaveStage();
        if ($("trigger").hidden) showPanel("room");
        roomMsg("");
    },
    onError(text) { stopScan(); backToMenu(text); },
    onStart(info) {
        O.players = info.players;
        O.you = info.you;
        O.goal = info.goal;
        O.weapons = info.weapons;
        O.mode = info.mode;
        O.ammo = info.ammo;
        O.winTeam = -1;
        O.p = [];
        stopScan();
        trig.setTesting(false);
        showPanel(null);
        roomMsg("");
        prepareSource().then((err) => { if (err) status(err); });
        enterStage("online", info.weapons, { ammo: info.ammo });
    },
    onState: applyState,
    onEvent,
    onLeft(text, backToRoom) {
        if (backToRoom) {
            leaveStage();
            showPanel("room");
            roomMsg(text);
        } else {
            stopScan();
            backToMenu(text);
        }
    },
});

/* ---------------- Match settings (host chooses, everyone sees) ---------------- */
const PRESETS = [
    { name: "All weapons", w: ALL_IDS },
    { name: "Pistol duel", w: ["pistol"] },
    { name: "Sniper battle", w: ["sniper"] },
    { name: "Close combat", w: ["smg", "shotgun"] },
];
const sameSet = (a, b) => a.length === b.length && a.every((x) => b.includes(x));
const weaponStats = (W) => [
    `${W.mag} rds`,
    `${W.dmg.body} body`,
    W.auto ? "auto" : "",
    W.spread ? "close range" : "",
    W.zoom ? `${W.zoom}× scope` : "",
].filter(Boolean).join(" · ");

function renderSettings(st, isHost) {
    const box = $("settings");
    box.classList.toggle("readonly", !isHost);
    $("setBy").textContent = isHost ? "You choose · everyone sees it" : "Set by the host";
    for (const b of $("goalSeg").children) b.classList.toggle("on", Number(b.dataset.goal) === st.goal);
    for (const b of $("modeSeg").children) b.classList.toggle("on", b.dataset.mode === st.mode);
    for (const b of $("ammoSeg").children) b.classList.toggle("on", b.dataset.ammo === st.ammo);
    $("ammoNote").hidden = st.ammo !== "limited";

    const pre = $("presets");
    pre.innerHTML = "";
    let matched = false;
    for (const p of PRESETS) {
        const b = document.createElement("button");
        b.textContent = p.name;
        const on = sameSet(p.w, st.weapons);
        matched ||= on;
        b.classList.toggle("on", on);
        b.addEventListener("click", () => net.setSettings({ weapons: p.w }));
        pre.append(b);
    }
    if (!matched) {
        const b = document.createElement("button");
        b.textContent = "Custom";
        b.className = "on";
        b.disabled = true;
        pre.append(b);
    }

    const cards = $("wcards");
    cards.innerHTML = "";
    for (const W of WEAPON_LIST) {
        const c = document.createElement("button");
        c.className = "wcard";
        c.classList.toggle("on", st.weapons.includes(W.id));
        const n = document.createElement("b");
        n.textContent = W.name;
        const d = document.createElement("small");
        d.textContent = weaponStats(W);
        c.append(n, d);
        c.addEventListener("click", () => {
            const has = st.weapons.includes(W.id);
            if (has && st.weapons.length === 1) { replay(c, "shake"); return; }   // at least one weapon
            net.setSettings({ weapons: has ? st.weapons.filter((x) => x !== W.id) : [...st.weapons, W.id] });
        });
        cards.append(c);
    }
}

function renderRoom(r) {
    const teamsOn = !!r.settings && r.settings.mode === "teams";
    $("roomCode").textContent = r.code;
    const list = $("roster");
    list.innerHTML = "";
    r.players.forEach((p, i) => {
        const li = document.createElement("li");
        const who = document.createElement("div");
        who.className = "who";
        const span = document.createElement("span");
        span.textContent = p.name;
        who.append(lookDots(p.look), span);
        if (teamsOn) {
            const pill = document.createElement("span");
            pill.className = `tpill t${p.team || 0}`;
            pill.textContent = TEAMS[p.team || 0];
            who.prepend(pill);
        }
        const tag = document.createElement("small");
        tag.textContent = [i === 0 ? "HOST" : "", i === r.you ? "YOU" : ""].filter(Boolean).join(" · ");
        li.append(who, tag);
        list.append(li);
    });
    if (r.players.length < 2) {
        const li = document.createElement("li");
        li.className = "empty";
        li.textContent = "Waiting for players… (2–6)";
        list.append(li);
    }

    // Warn about looks that cameras can't tell apart
    const warns = [];
    if (r.players.length >= 3) {
        const noShirt = r.players.filter((p) => !p.look || !p.look.shirt).map((p) => p.name);
        if (noShirt.length) warns.push(`${noShirt.join(", ")}: pick your shirt colour.`);
        for (let a = 0; a < r.players.length; a++) {
            for (let b = a + 1; b < r.players.length; b++) {
                const A = r.players[a].look && r.players[a].look.shirt;
                const B = r.players[b].look && r.players[b].look.shirt;
                if (A && B && dist(A.lab, B.lab) < ID_SIMILAR) warns.push(`${r.players[a].name} and ${r.players[b].name} look too similar.`);
            }
        }
    }
    $("lookWarn").textContent = warns.join(" ");
    $("lookWarn").hidden = !warns.length;

    const isHost = r.role === "host";
    const both = !teamsOn || [0, 1].every((t) => r.players.some((p) => (p.team || 0) === t));
    const enough = r.players.length >= 2 && both;
    $("teamPick").hidden = !teamsOn;
    const mine = (r.players[r.you] && r.players[r.you].team) || 0;
    for (const b of $("teamSeg").children) b.classList.toggle("on", Number(b.dataset.team) === mine);
    $("balanceBtn").hidden = !isHost;
    renderSettings(r.settings || { goal: 5, weapons: ALL_IDS }, isHost);
    $("startMatchBtn").hidden = !isHost;
    $("startMatchBtn").disabled = !enough;
    $("startMatchBtn").textContent = enough ? `START MATCH (${r.players.length} PLAYERS)` : r.players.length < 2 ? "WAITING FOR PLAYERS…" : "BOTH TEAMS NEED A PLAYER";
    $("roomWait").hidden = isHost;
    $("shareBtn").hidden = !isHost;
}

async function createRoom() {
    motion.request();          // iPhone asks for motion access; must happen in the tap
    readName();
    Sound.init();
    setMenuBusy(true, "Starting camera…");
    const err = await prepareSource();
    if (err) { setMenuBusy(false); return menuMsg(err); }
    loadModel().catch(() => { /* shown when the match starts */ });
    menuMsg("Creating room…");
    roomMsg("");
    net.host(S.name, S.look);
}

async function joinRoom() {
    motion.request();          // iPhone asks for motion access; must happen in the tap
    const code = cleanCode($("codeInput").value);
    if (code.length !== CODE_LEN) return menuMsg(`Enter the ${CODE_LEN}-letter room code.`);
    readName();
    Sound.init();
    setMenuBusy(true, "Starting camera…");
    const err = await prepareSource();
    if (err) { setMenuBusy(false); return menuMsg(err); }
    loadModel().catch(() => { /* shown when the match starts */ });
    menuMsg(`Joining room ${code}…`);
    roomMsg("");
    net.join(code, S.name, S.look);
}

async function startTraining(startSource) {
    motion.request();          // iPhone asks for motion access; must happen in the tap
    readName();
    Sound.init();
    setMenuBusy(true, "Starting camera…");
    let err = "";
    if (startSource) {
        try { await startSource(); } catch (e) { err = `Could not open that file (${e.name || e.message}).`; }
    } else {
        err = await prepareSource();
    }
    setMenuBusy(false);
    if (err) return menuMsg(err);
    menuMsg("");
    showPanel(null);
    enterStage("training");
}

async function share(btn) {
    const url = net.inviteURL();
    const text = `Play Strike Zone AR with me! Room code: ${net.code}`;
    if (navigator.share) {
        try { await navigator.share({ title: "Strike Zone AR", text, url }); return; } catch { /* cancelled -> copy */ }
    }
    let ok = false;
    try { await navigator.clipboard.writeText(url); ok = true; } catch { /* no clipboard */ }
    btn.textContent = ok ? "Link copied!" : url;
    setTimeout(() => { btn.textContent = "Share invite link"; }, 2000);
}

/* ---------------- Input ---------------- */
$("createBtn").addEventListener("click", createRoom);
$("joinBtn").addEventListener("click", joinRoom);
$("codeInput").addEventListener("input", (e) => {
    const v = cleanCode(e.target.value);
    if (v !== e.target.value) e.target.value = v;
});
$("codeInput").addEventListener("keydown", (e) => { if (e.key === "Enter") joinRoom(); });
$("trainBtn").addEventListener("click", () => startTraining());

$("fileInput").addEventListener("change", (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    const url = URL.createObjectURL(file);
    startTraining(() => (file.type.startsWith("image/") ? startImageURL(url, false) : startVideoURL(url, false)));
});

$("goalSeg").addEventListener("click", (e) => {
    const b = e.target.closest("[data-goal]");
    if (b) net.setSettings({ goal: Number(b.dataset.goal) });
});
$("startMatchBtn").addEventListener("click", () => { Sound.init(); net.startMatch(); });
$("modeSeg").addEventListener("click", (e) => { const b = e.target.closest("[data-mode]"); if (b) net.setSettings({ mode: b.dataset.mode }); });
$("ammoSeg").addEventListener("click", (e) => { const b = e.target.closest("[data-ammo]"); if (b) net.setSettings({ ammo: b.dataset.ammo }); });
$("teamSeg").addEventListener("click", (e) => { const b = e.target.closest("[data-team]"); if (b) net.setTeam(Number(b.dataset.team)); });
$("balanceBtn").addEventListener("click", () => net.balanceTeams());
for (const row of document.querySelectorAll("[data-motion]")) {
    row.addEventListener("click", async () => {
        const ok = await motion.request();
        if (!ok) { for (const r of document.querySelectorAll(".motionState")) r.textContent = "Motion sensors blocked: allow them in browser settings"; return; }
        motion.setGestures(!motion.st.gestures);
        renderMotionRows();
    });
}
$("shareBtn").addEventListener("click", (e) => share(e.currentTarget));
$("leaveRoomBtn").addEventListener("click", () => { net.leave(); backToMenu(); });
$("scanBtn").addEventListener("click", () => { Sound.init(); scanShirt(); });
for (const row of document.querySelectorAll("[data-open-trigger]")) row.addEventListener("click", openTrigger);
for (const b of document.querySelectorAll("#trigger [data-go]")) {
    b.addEventListener("click", (e) => { e.currentTarget.blur(); startListening("fire"); });   // blur: a remote's Enter must not click it again
}
$("altSet").addEventListener("click", (e) => { e.currentTarget.blur(); startListening("alt"); });
$("clearAlt").addEventListener("click", () => { trig.clear("alt"); renderReady(); renderTrigRows(); });
$("trigRemove").addEventListener("click", () => { trig.clear("fire"); trig.clear("alt"); renderTrigRows(); showTView("connect"); });
$("trigDone").addEventListener("click", closeTrigger);
$("trigBack").addEventListener("click", trigBack);
$("scanCancel").addEventListener("click", async () => {
    stopScan();
    showPanel(net.role ? "room" : "menu");
    const err = await prepareSource();
    if (err) roomMsg(err);
});
$("againBtn").addEventListener("click", () => net.rematch());
$("settingsBtn").addEventListener("click", () => net.toRoom());
$("resLeave").addEventListener("click", () => { net.leave(); backToMenu(); });

$("stage").addEventListener("pointerdown", (e) => {
    if (e.target.closest("button, a, input, label, .overlay")) return;
    e.preventDefault();
    // Tapping an ammo crate picks it up (crates shown without motion sensors) or explains how
    const c = S.crates.find((x) => x.on && Math.hypot(x.sx - e.clientX, x.sy - e.clientY) < 50);
    if (c && cratesOn()) {
        if (c.fixed) collectCrate(c, performance.now());
        else floatText("HOLD THE CROSSHAIR ON IT", performance.now());
        return;
    }
    S.trigger = true;
    fire();
});
$("fireBtn").addEventListener("pointerdown", (e) => { e.preventDefault(); S.trigger = true; fire(); });
const release = () => { S.trigger = false; };
window.addEventListener("pointerup", release);
window.addEventListener("pointercancel", release);
window.addEventListener("blur", release);
$("scopeBtn").addEventListener("click", () => setScope(!S.scoped));
$("reloadBtn").addEventListener("click", reload);
$("skelBtn").addEventListener("click", () => {
    S.skeleton = !S.skeleton;
    $("skelBtn").classList.toggle("active", S.skeleton);
});
$("exitBtn").addEventListener("click", () => {
    if (S.mode === "online") net.leave();
    backToMenu();
});
$("photosBtn").addEventListener("click", openGallery);
$("closeGallery").addEventListener("click", () => { $("gallery").hidden = true; });

window.addEventListener("keydown", (e) => {
    if (!S.running || e.target.tagName === "INPUT") return;
    // Many Bluetooth selfie remotes send Enter or a volume key
    if (["Space", "Enter", "NumpadEnter"].includes(e.code) || ["AudioVolumeUp", "VolumeUp"].includes(e.key)) {
        e.preventDefault();
        S.trigger = true;
        fire();
    } else if (/^Digit[1-4]$/.test(e.code)) switchWeapon(WEAPON_LIST[Number(e.code.slice(5)) - 1].id);
    else if (e.code === "KeyZ") setScope(!S.scoped);
    else if (e.code === "KeyR") reload();
    else if (e.code === "KeyK") $("skelBtn").click();
});

window.addEventListener("resize", resize);
document.addEventListener("visibilitychange", async () => {
    if (!document.hidden && S.running && !S.wake) {
        try { S.wake = await navigator.wakeLock?.request("screen"); } catch { /* optional */ }
    }
    if (document.hidden) S.wake = null;
});

$("nameInput").value = localStorage.getItem("sz-name") || "";
loadLook();
renderSwatches();

// Invite link (?room=CODE): code filled in, ready to join
const fromLink = cleanCode(new URLSearchParams(location.search).get("room"));
if (fromLink.length === CODE_LEN) {
    $("codeInput").value = fromLink;
    menuMsg("Enter your name and tap JOIN.");
}
if (testSrc) $("trainBtn").textContent = "TRAINING (TEST FILE)";

// Exposed for debugging in the console
window.addEventListener("keyup", (e) => {
    if (["Space", "Enter", "NumpadEnter"].includes(e.code)) S.trigger = false;
});

window.SZ = { S, O, net, fire, reload, identify, switchWeapon, setScope, trig, motion, collectCrate };
renderTrigRows();
renderMotionRows();
