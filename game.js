/* =========================================================
   Strike Zone AR, v0.1 (solo training)
   - Back camera fills the screen; a pose model finds people.
   - The crosshair is the screen centre (= the frame centre, since
     the video is "object-fit: cover" and centred).
   - Fire -> hit.js decides head / body / limb -> damage.
   - Each person seen gets a temporary "TARGET n" tag with health.
   ========================================================= */
import { PoseLandmarker, FilesetResolver } from "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14";

const Hit = window.Hit;
const WASM = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm";
const MODEL = "https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task";

const WEAPON = { name: "PISTOL", mag: 12, fireDelay: 220, damage: 25, reloadMs: 1400 };
const MULT = { head: 4, body: 1, limb: 0.6 };
const MAX_HP = 100;
const RESPAWN_MS = 4000;
const LOST_MS = 1500;        // forget a target not seen for this long
const FRESH_MS = 450;        // poses older than this don't count for a shot
const MAX_PHOTOS = 20;
const BONES = [[11, 12], [11, 13], [13, 15], [12, 14], [14, 16], [11, 23], [12, 24], [23, 24],
    [23, 25], [25, 27], [24, 26], [26, 28], [0, 7], [0, 8]];

const $ = (id) => document.getElementById(id);
const video = $("cam");
const still = $("still");
const canvas = $("fx");
const ctx = canvas.getContext("2d");
const gunwrap = $("gunwrap");

const S = {
    running: false,
    model: null,
    cpu: false,
    src: null,
    stream: null,
    poses: [],
    links: [],               // links[i] = target object of poses[i]
    posesAt: 0,
    lastFrame: -1,
    targets: [],
    nextId: 1,
    aim: null,
    ammo: WEAPON.mag,
    reloading: false,
    lastShot: 0,
    stats: { shots: 0, hits: 0, heads: 0, kills: 0, score: 0 },
    floats: [],
    photos: [],
    skeleton: false,
    name: "",
    wake: null,
};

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
        shot() { burst(0.22, 0.9, 6500); tone("sine", 150, 45, 0.18, 0.8); },
        empty() { tone("square", 1900, 0, 0.03, 0.12); },
        reload() { tone("square", 900, 0, 0.04, 0.18); tone("square", 620, 0, 0.05, 0.22, WEAPON.reloadMs / 1000 - 0.25); },
        hit() { tone("sine", 1300, 0, 0.06, 0.35); },
        head() { tone("sine", 1900, 0, 0.25, 0.4); tone("sine", 2850, 0, 0.2, 0.2); },
        kill() { tone("sawtooth", 230, 70, 0.35, 0.25, 0.05); },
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

function stopStream() {
    S.stream?.getTracks().forEach((t) => t.stop());
    S.stream = null;
}

async function startCamera() {
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
        throw new Error("insecure");
    }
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
    stopStream();
    video.srcObject = null;
    if (remote) video.crossOrigin = "anonymous"; else video.removeAttribute("crossorigin");
    video.src = url;
    video.loop = true;
    video.muted = true;
    await video.play();
    useSource(video);
}

async function startImageURL(url, remote) {
    stopStream();
    if (remote) still.crossOrigin = "anonymous"; else still.removeAttribute("crossorigin");
    still.src = url;
    await still.decode();
    useSource(still);
}

/* ---------------- Pose model ---------------- */
async function makeModel(delegate) {
    const files = await FilesetResolver.forVisionTasks(WASM);
    return PoseLandmarker.createFromOptions(files, {
        baseOptions: { modelAssetPath: MODEL, delegate },
        runningMode: "VIDEO",
        numPoses: 4,
        minPoseDetectionConfidence: 0.5,
        minPosePresenceConfidence: 0.5,
        minTrackingConfidence: 0.5,
    });
}

async function loadModel() {
    if (S.model) return;
    status("Loading AI model…");
    try {
        S.model = await makeModel("GPU");
    } catch (e) {
        console.warn("GPU model failed, using CPU", e);
        S.cpu = true;
        S.model = await makeModel("CPU");
    }
    status("");
    feed("READY · AIM AT A PERSON", true);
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

/* ---------------- Targets (follow people between frames) ---------------- */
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
            best = { id: S.nextId++, hp: MAX_HP, deadUntil: 0 };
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

/* ---------------- Main loop ---------------- */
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
                const r = S.model.detectForVideo(S.src, now);
                S.poses = r.landmarks || [];
                S.posesAt = now;
                track(now, w, h);
            } catch (e) {
                modelFailed(e);
            }
        }
    }

    S.aim = w && now - S.posesAt < FRESH_MS ? Hit.pick(S.poses, w / 2, h / 2, w, h) : null;
    const target = S.aim && S.links[S.aim.index];
    $("crosshair").classList.toggle("on", !!target && !target.deadUntil);
    draw(now, w, h);
}

/* ---------------- Shooting ---------------- */
function fire() {
    if (!S.running) return;
    const now = performance.now();
    if (S.reloading || now - S.lastShot < WEAPON.fireDelay) return;
    if (S.ammo <= 0) { Sound.empty(); reload(); return; }

    S.lastShot = now;
    S.ammo--;
    S.stats.shots++;
    Sound.shot();
    buzz(25);
    replay(gunwrap, "recoil");
    replay($("muzzle"), "on");
    replay($("crosshair"), "fire", 120);

    const target = S.aim && now - S.posesAt < FRESH_MS ? S.links[S.aim.index] : null;
    if (target && !target.deadUntil) applyHit(target, S.aim.part, now);

    hud();
    if (S.ammo === 0) setTimeout(reload, 300);
}

function applyHit(t, part, now) {
    const head = part === "head";
    const dmg = Math.round(WEAPON.damage * MULT[part]);
    t.hp = Math.max(0, t.hp - dmg);
    S.stats.hits++;
    S.stats.score += 10;
    if (head) S.stats.heads++;

    const killed = t.hp <= 0;
    const marker = $("hitmarker");
    marker.classList.toggle("head", head && !killed);
    marker.classList.toggle("kill", killed);
    replay(marker, "show");
    if (head) Sound.head(); else Sound.hit();
    buzz(head ? [20, 40, 60] : 40);
    S.floats.push({
        text: head ? `${dmg} HEADSHOT` : String(dmg),
        head,
        born: now,
        x: innerWidth / 2 + (Math.random() * 50 - 25),
        y: innerHeight / 2 - 28,
    });

    if (killed) {
        t.deadUntil = now + RESPAWN_MS;
        S.stats.kills++;
        S.stats.score += 100 + (head ? 50 : 0);
        Sound.kill();
        setTimeout(() => buzz([60, 40, 140]), 60);
        feed(`ELIMINATED ${label(t)}${head ? " · HEADSHOT" : ""}`);
        snapPhoto(t, head);
    }
}

function reload() {
    if (!S.running || S.reloading || S.ammo === WEAPON.mag) return;
    S.reloading = true;
    Sound.reload();
    gunwrap.classList.add("reloading");
    hud();
    setTimeout(() => {
        S.ammo = WEAPON.mag;
        S.reloading = false;
        gunwrap.classList.remove("reloading");
        hud();
    }, WEAPON.reloadMs);
}

// Restart a CSS animation class
function replay(el, cls, ms) {
    el.classList.remove(cls);
    void el.offsetWidth;
    el.classList.add(cls);
    if (ms) setTimeout(() => el.classList.remove(cls), ms);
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
    const k = Math.max(innerWidth / w, innerHeight / h);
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
        drawTag(p.x, p.y, t, now);
    }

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

function drawTag(x, y, t, now) {
    const W = 112;
    x = Math.max(W / 2 + 6, Math.min(innerWidth - W / 2 - 6, x));
    y = Math.max(48, Math.min(innerHeight - 60, y));
    const dead = t.deadUntil > 0;

    ctx.textAlign = "center";
    ctx.font = "800 13px system-ui, sans-serif";
    ctx.lineWidth = 3;
    ctx.strokeStyle = "rgba(0,0,0,0.75)";
    ctx.fillStyle = dead ? "#ff6b6b" : "#ffffff";
    const name = dead ? `ELIMINATED · ${Math.ceil((t.deadUntil - now) / 1000)}` : label(t);
    ctx.strokeText(name, x, y - 8);
    ctx.fillText(name, x, y - 8);

    if (dead) return;
    ctx.fillStyle = "rgba(0,0,0,0.6)";
    ctx.fillRect(x - W / 2, y - 2, W, 8);
    const f = t.hp / MAX_HP;
    ctx.fillStyle = f > 0.5 ? "#4ade80" : f > 0.25 ? "#ffd23f" : "#ff3b3b";
    ctx.fillRect(x - W / 2 + 1, y - 1, (W - 2) * f, 6);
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
function snapPhoto(t, head) {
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
    g.fillText(`${label(t)}${head ? " · HEADSHOT" : ""}`, 28, H - 46);
    g.globalAlpha = 0.8;
    g.fillText(`by ${S.name} · ${time} · STRIKE ZONE AR`, 28, H - 18);
    g.globalAlpha = 1;

    let url;
    try { url = c.toDataURL("image/jpeg", 0.82); } catch { return; }   // remote source without CORS
    S.photos.unshift({ url, n: S.stats.kills });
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

/* ---------------- HUD ---------------- */
function hud() {
    const st = S.stats;
    $("ammo").textContent = S.ammo;
    $("ammo").parentElement.classList.toggle("low", S.ammo <= 3);
    $("reloadBtn").textContent = S.reloading ? "RELOADING…" : "RELOAD";
    $("reloadBtn").classList.toggle("busy", S.reloading);
    $("score").textContent = st.score;
    $("kills").textContent = st.kills;
    $("acc").textContent = st.shots ? `${Math.round((st.hits / st.shots) * 100)}%` : "0%";
    $("hs").textContent = st.hits ? `${Math.round((st.heads / st.hits) * 100)}%` : "0%";
}

function status(text) { $("status").textContent = text; }

function feed(text, info = false) {
    const box = $("feed");
    const d = document.createElement("div");
    d.textContent = text;
    if (info) d.className = "info";
    box.prepend(d);
    while (box.children.length > 3) box.lastChild.remove();
    setTimeout(() => d.remove(), 3200);
}

/* ---------------- Start / stop ---------------- */
function menuMsg(text) { $("menuMsg").textContent = text; }

function cameraError(e) {
    if (e.message === "insecure") return "Camera needs HTTPS (or localhost). Open the game from an https:// link.";
    if (e.name === "NotAllowedError") return "Camera permission was blocked. Allow the camera for this site and try again.";
    if (e.name === "NotFoundError" || e.name === "OverconstrainedError") return "No camera found on this device.";
    return `Could not start the camera (${e.name || e.message}).`;
}

async function begin(startSource, isCamera = false) {
    S.name = ($("nameInput").value.trim() || "Player").slice(0, 16);
    localStorage.setItem("sz-name", S.name);
    Sound.init();
    menuMsg("");
    $("startBtn").disabled = true;
    try {
        await startSource();
    } catch (e) {
        console.error(e);
        menuMsg(isCamera ? cameraError(e) : `Could not open that file (${e.name || e.message}).`);
        $("startBtn").disabled = false;
        return;
    }
    $("startBtn").disabled = false;

    Object.assign(S, {
        running: true, targets: [], links: [], poses: [], nextId: 1, ammo: WEAPON.mag,
        reloading: false, floats: [], stats: { shots: 0, hits: 0, heads: 0, kills: 0, score: 0 },
    });
    $("pname").textContent = S.name.toUpperCase();
    $("wname").textContent = WEAPON.name;
    $("mag").textContent = WEAPON.mag;
    document.body.classList.add("playing");
    resize();
    hud();
    try { S.wake = await navigator.wakeLock?.request("screen"); } catch { /* optional */ }
    requestAnimationFrame(frame);
    loadModel().catch((e) => {
        console.error(e);
        status("AI model could not load. Check your internet and reload.");
    });
}

function end() {
    S.running = false;
    stopStream();
    video.pause();
    S.wake?.release?.();
    S.wake = null;
    document.body.classList.remove("playing");
}

/* ---------------- Input ---------------- */
// Testing helper: ?src=<image or video URL> plays a remote file instead of the camera
const testSrc = new URLSearchParams(location.search).get("src");
if (testSrc) $("startBtn").textContent = "START (TEST FILE)";

$("startBtn").addEventListener("click", () => {
    if (!testSrc) return begin(startCamera, true);
    const isImage = /\.(jpe?g|png|webp|gif)(\?|$)/i.test(testSrc);
    begin(() => (isImage ? startImageURL(testSrc, true) : startVideoURL(testSrc, true)));
});

$("fileInput").addEventListener("change", (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    const url = URL.createObjectURL(file);
    begin(() => (file.type.startsWith("image/") ? startImageURL(url, false) : startVideoURL(url, false)));
});

$("stage").addEventListener("pointerdown", (e) => {
    if (e.target.closest("button, a, input, label")) return;
    e.preventDefault();
    fire();
});
$("fireBtn").addEventListener("pointerdown", (e) => { e.preventDefault(); fire(); });
$("reloadBtn").addEventListener("click", reload);
$("skelBtn").addEventListener("click", () => {
    S.skeleton = !S.skeleton;
    $("skelBtn").classList.toggle("active", S.skeleton);
});
$("exitBtn").addEventListener("click", end);
$("photosBtn").addEventListener("click", openGallery);
$("closeGallery").addEventListener("click", () => { $("gallery").hidden = true; });

window.addEventListener("keydown", (e) => {
    if (!S.running || e.target.tagName === "INPUT") return;
    // Many Bluetooth selfie remotes send Enter or a volume key
    if (["Space", "Enter", "NumpadEnter"].includes(e.code) || ["AudioVolumeUp", "VolumeUp"].includes(e.key)) {
        e.preventDefault();
        fire();
    } else if (e.code === "KeyR") reload();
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

// Expose state for debugging in the console
window.SZ = { S, fire, reload };
