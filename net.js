/* =========================================================
   Online 1v1 over PeerJS (WebRTC), same approach as the snake game
   - The host opens a room with a 5-letter code; the guest joins by
     code or ?room= invite link. The PeerJS cloud server is used only
     to introduce the two phones; after that data goes phone to phone
     (stays on the local network when both are on the same WiFi/hotspot).
   - The host is the referee: every hit (its own and the guest's) goes
     through applyHit(), which owns health, kills, respawns and the winner.
     Both phones receive the same state snapshots and events, so game.js
     never needs to know whether it is host or guest.
   - Times are sent as "ms remaining", so the phones' clocks don't matter.
   ========================================================= */
const PEER_SRC = "https://unpkg.com/peerjs@1.5.4/dist/peerjs.min.js";
const PREFIX = "strikezone-v1-";
const CODE_CHARS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";   // no 0/O, 1/I/L
export const CODE_LEN = 5;

export const DMG = { head: 100, body: 25, limb: 15 };
export const MAX_HP = 100;
const RESPAWN_MS = 5000;
const SHIELD_MS = 1500;          // no damage right after (re)spawn
const COUNTDOWN_MS = 3000;
const MIN_HIT_GAP = 150;         // host ignores hits faster than this (cheat / double send)

export const cleanCode = (s) => String(s || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, CODE_LEN);
const cleanName = (s, i) => String(s || "").trim().slice(0, 16) || `Player ${i + 1}`;

let peerLoading = null;
function loadPeer() {
    if (window.Peer) return Promise.resolve();
    if (!peerLoading) {
        peerLoading = new Promise((res, rej) => {
            const s = document.createElement("script");
            s.src = PEER_SRC;
            s.crossOrigin = "anonymous";
            s.onload = () => (window.Peer ? res() : rej(new Error("no Peer")));
            s.onerror = () => { peerLoading = null; rej(new Error("load failed")); };
            document.head.appendChild(s);
        });
    }
    return peerLoading;
}

function errText(err) {
    const t = err && err.type;
    if (t === "peer-unavailable") return "Room not found. Check the code, and make sure the host still has the room open.";
    if (t === "browser-incompatible") return "This browser doesn't support online play (WebRTC).";
    if (t === "network" || t === "server-error" || t === "socket-error" || t === "socket-closed")
        return "Couldn't reach the connection server. Check your internet.";
    return `Connection error (${t || "unknown"})`;
}

/*  handlers: onRoom(room), onError(text), onStart(info), onState(snap),
              onEvent(ev), onLeft(text, backToRoom)                      */
export function makeNet(h) {
    let peer = null;
    let conn = null;            // host: the guest's connection · guest: connection to the host
    let role = null;            // "host" | "guest" | null
    let code = "";
    let names = [];
    let joinTimer = 0;
    let tickTimer = 0;
    let M = null;               // host only: the match

    const send = (m) => { if (conn && conn.open) try { conn.send(m); } catch { /* ignore */ } };
    const room = () => ({ code, role, you: role === "host" ? 0 : 1, names: names.slice() });

    function cleanup() {
        clearTimeout(joinTimer);
        clearInterval(tickTimer);
        const p = peer;
        peer = null;
        conn = null;
        role = null;
        names = [];
        M = null;
        if (p) try { p.destroy(); } catch { /* ignore */ }
    }

    function fail(text) {
        cleanup();
        h.onError(text);
    }

    /* ---------------- Host ---------------- */
    async function host(name) {
        cleanup();
        try { await loadPeer(); } catch { return fail("Couldn't load the online library. Check your internet."); }
        openRoom(cleanName(name, 0), 0);
    }

    function openRoom(name, attempt) {
        code = Array.from({ length: CODE_LEN }, () => CODE_CHARS[(Math.random() * CODE_CHARS.length) | 0]).join("");
        const p = new window.Peer(PREFIX + code, { debug: 0 });
        peer = p;
        p.on("open", () => {
            if (peer !== p) return;
            role = "host";
            names = [name];
            h.onRoom(room());
        });
        p.on("connection", (c) => { if (peer === p) onGuest(c); });
        p.on("error", (err) => {
            if (peer !== p) return;
            if (err.type === "unavailable-id" && attempt < 4) {
                peer = null;
                p.destroy();
                return openRoom(name, attempt + 1);          // code taken, try another
            }
            if (err.type === "peer-unavailable") return;
            if (role === "host" && M) return;                 // match running: signaling trouble doesn't matter
            fail(errText(err));
        });
        p.on("disconnected", () => {
            if (peer === p) setTimeout(() => { if (peer === p && p.disconnected) try { p.reconnect(); } catch { /* ignore */ } }, 1500);
        });
    }

    function onGuest(c) {
        c.on("data", (m) => {
            if (!m || typeof m !== "object") return;
            if (m.t === "hello") {
                if (conn && conn !== c && conn.open) {
                    try { c.send({ t: "deny", why: "This room already has 2 players." }); } catch { /* ignore */ }
                    setTimeout(() => { try { c.close(); } catch { /* ignore */ } }, 400);
                    return;
                }
                conn = c;
                names = [names[0], cleanName(m.name, 1)];
                send({ t: "room", code, names });
                h.onRoom(room());
            } else if (m.t === "hit" && c === conn) {
                applyHit(1, m.part);
            }
        });
        const drop = () => {
            if (c !== conn || role !== "host") return;
            const who = names[1] || "Your opponent";
            conn = null;
            names = [names[0]];
            M = null;
            clearInterval(tickTimer);
            h.onLeft(`${who} left the room.`, true);
            h.onRoom(room());
        };
        c.on("close", drop);
        c.on("error", drop);
    }

    function startMatch(goal) {
        if (role !== "host" || names.length < 2) return;
        const now = performance.now();
        M = {
            st: "count",
            goal: [3, 5, 10].includes(goal) ? goal : 5,
            winner: -1,
            countUntil: now + COUNTDOWN_MS,
            p: names.map(() => ({ hp: MAX_HP, k: 0, d: 0, deadUntil: 0, shieldUntil: now + COUNTDOWN_MS + SHIELD_MS, lastHit: 0 })),
        };
        send({ t: "start", names, goal: M.goal, you: 1 });
        h.onStart({ names: names.slice(), goal: M.goal, you: 0 });
        broadcast();
        clearInterval(tickTimer);
        tickTimer = setInterval(tick, 100);
    }

    // Countdown and respawns run on the host's clock
    function tick() {
        if (!M) return;
        const now = performance.now();
        let changed = false;
        if (M.st === "count" && now >= M.countUntil) {
            M.st = "play";
            emit({ k: "go" });
            changed = true;
        }
        M.p.forEach((p, i) => {
            if (p.deadUntil && now >= p.deadUntil && M.st === "play") {
                p.deadUntil = 0;
                p.hp = MAX_HP;
                p.shieldUntil = now + SHIELD_MS;
                emit({ k: "respawn", who: i });
                changed = true;
            }
        });
        if (changed) broadcast();
    }

    function applyHit(by, part) {
        if (!M || M.st !== "play" || !(part in DMG)) return;
        const now = performance.now();
        const shooter = M.p[by];
        const to = 1 - by;
        const target = M.p[to];
        if (!shooter || !target || shooter.deadUntil || target.deadUntil) return;
        if (now - shooter.lastHit < MIN_HIT_GAP) return;
        shooter.lastHit = now;
        if (target.shieldUntil > now) { emit({ k: "shield", by, to }); return; }

        const dmg = DMG[part];
        target.hp = Math.max(0, target.hp - dmg);
        emit({ k: "hit", by, to, part, dmg });
        if (target.hp === 0) {
            target.deadUntil = now + RESPAWN_MS;
            target.d++;
            shooter.k++;
            emit({ k: "kill", by, to, part });
            if (shooter.k >= M.goal) {
                M.st = "over";
                M.winner = by;
                target.deadUntil = 0;
                clearInterval(tickTimer);
            }
        }
        broadcast();
    }

    function snapshot() {
        const now = performance.now();
        const left = (t) => Math.max(0, Math.round(t - now));
        return {
            st: M.st,
            goal: M.goal,
            winner: M.winner,
            count: M.st === "count" ? left(M.countUntil) : 0,
            p: M.p.map((p) => ({ hp: p.hp, k: p.k, d: p.d, dead: p.deadUntil ? left(p.deadUntil) : 0, shield: left(p.shieldUntil) })),
        };
    }

    function broadcast() {
        if (!M) return;
        const s = snapshot();
        send({ t: "state", s });
        h.onState(s);
    }

    function emit(ev) {
        send({ t: "ev", ev });
        h.onEvent(ev);
    }

    /* ---------------- Guest ---------------- */
    async function join(roomCode, name) {
        cleanup();
        code = cleanCode(roomCode);
        try { await loadPeer(); } catch { return fail("Couldn't load the online library. Check your internet."); }
        const p = new window.Peer({ debug: 0 });
        peer = p;
        p.on("open", () => {
            if (peer !== p) return;
            const c = p.connect(PREFIX + code, { reliable: true, serialization: "json" });
            conn = c;
            c.on("open", () => send({ t: "hello", name: cleanName(name, 1) }));
            c.on("data", (m) => { if (conn === c) onHostMsg(m); });
            const lost = () => {
                if (conn !== c) return;
                const text = role === "guest" ? "Lost connection to the host (or the host closed the room)." : "Couldn't connect to the room.";
                cleanup();
                h.onLeft(text, false);
            };
            c.on("close", lost);
            c.on("error", lost);
        });
        p.on("error", (err) => {
            if (peer !== p) return;
            if (role === "guest" && err.type !== "peer-unavailable") return;
            fail(errText(err));
        });
        joinTimer = setTimeout(() => {
            if (peer === p && !role) fail("Couldn't connect to the room. Check the code and make sure both phones are online.");
        }, 15000);
    }

    function onHostMsg(m) {
        if (!m || typeof m !== "object") return;
        if (m.t === "room") {
            clearTimeout(joinTimer);
            role = "guest";
            names = Array.isArray(m.names) ? m.names.slice(0, 2).map((n, i) => cleanName(n, i)) : names;
            h.onRoom(room());
        } else if (m.t === "deny") {
            fail(String(m.why || "The host declined."));
        } else if (m.t === "start") {
            names = Array.isArray(m.names) ? m.names.slice(0, 2).map((n, i) => cleanName(n, i)) : names;
            h.onStart({ names: names.slice(), goal: m.goal | 0 || 5, you: 1 });
        } else if (m.t === "state" && m.s) {
            h.onState(m.s);
        } else if (m.t === "ev" && m.ev) {
            h.onEvent(m.ev);
        }
    }

    /* ---------------- Both ---------------- */
    function sendHit(part) {
        if (role === "host") applyHit(0, part);
        else if (role === "guest") send({ t: "hit", part });
    }

    return {
        host,
        join,
        startMatch,
        rematch: (goal) => startMatch(goal ?? M?.goal),
        sendHit,
        leave: cleanup,
        get role() { return role; },
        get code() { return code; },
        inviteURL: () => `${location.origin}${location.pathname}?room=${code}`,
    };
}
