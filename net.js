/* =========================================================
   Online play over PeerJS (WebRTC), 2–6 players, free-for-all
   - The host opens a room with a 5-letter code; others join by
     code or ?room= invite link. The PeerJS cloud server only
     introduces the phones; after that data goes phone to phone
     (stays on the local network on the same WiFi/hotspot).
   - Each player has a "look" (shirt/pants colour) so the others'
     cameras can tell who is who. The shooter's phone decides who
     was hit and sends { to, part }.
   - The host is the referee: every hit goes through applyHit(),
     which owns health, kills, respawns and the winner. All phones
     get the same state snapshots and events.
   - Times are sent as "ms remaining", so phone clocks don't matter.
   ========================================================= */
import { WEAPONS, WEAPON_LIST, damage } from "./weapons.js?v=6";

const PEER_SRC = "https://unpkg.com/peerjs@1.5.4/dist/peerjs.min.js";
const PREFIX = "strikezone-v1-";
const CODE_CHARS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";   // no 0/O, 1/I/L
export const CODE_LEN = 5;
export const MAX_PLAYERS = 6;

export const MAX_HP = 100;
const RESPAWN_MS = 5000;
const SHIELD_MS = 1500;          // no damage right after (re)spawn
const COUNTDOWN_MS = 3000;

export const cleanCode = (s) => String(s || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, CODE_LEN);
const ALL_WEAPONS = WEAPON_LIST.map((w) => w.id);

// Match settings chosen by the host: kills to win, allowed weapons, mode, ammo
export function cleanSettings(x) {
    const goal = [3, 5, 10].includes(x && x.goal) ? x.goal : 5;
    let weapons = Array.isArray(x && x.weapons) ? ALL_WEAPONS.filter((id) => x.weapons.includes(id)) : ALL_WEAPONS;
    if (!weapons.length) weapons = ALL_WEAPONS;
    const mode = x && x.mode === "teams" ? "teams" : "ffa";
    const ammo = x && x.ammo === "limited" ? "limited" : "unlimited";
    return { goal, weapons, mode, ammo };
}
export const TEAMS = ["RED", "BLUE"];

const cleanName = (s, i) => String(s || "").trim().slice(0, 16) || `Player ${i + 1}`;

// A look arrives from another phone: keep only well-formed numbers
function cleanLook(l) {
    const part = (p) => {
        if (!p || !Array.isArray(p.lab) || p.lab.length !== 3 || !p.lab.every(Number.isFinite)) return null;
        const hex = /^#[0-9a-f]{6}$/i.test(p.hex) ? p.hex : "#888888";
        return { lab: p.lab.map((v) => Math.round(v * 10) / 10), hex, scanned: !!p.scanned };
    };
    return { shirt: part(l && l.shirt), pants: part(l && l.pants) };
}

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
              onEvent(ev), onLeft(text, backToRoom)                        */
export function makeNet(h) {
    let peer = null;
    let role = null;            // "host" | "guest" | null
    let code = "";
    let joinTimer = 0;
    let tickTimer = 0;
    // Host
    let roster = [];            // [{ name, look, conn }] — index 0 = host (conn null)
    let M = null;               // the match; M.p[i] lines up with M.players[i]
    let settings = cleanSettings(null);
    // Guest
    let hostConn = null;
    let lastRoom = null;

    const send = (c, m) => { if (c && c.open) try { c.send(m); } catch { /* ignore */ } };
    const publicList = () => roster.map((r) => ({ name: r.name, look: r.look, team: r.team }));
    const smallerTeam = () => (roster.filter((r) => r.team === 1).length < roster.filter((r) => r.team === 0).length ? 1 : 0);

    function cleanup() {
        clearTimeout(joinTimer);
        clearInterval(tickTimer);
        const p = peer;
        peer = null;
        role = null;
        roster = [];
        M = null;
        hostConn = null;
        lastRoom = null;
        if (p) try { p.destroy(); } catch { /* ignore */ }
    }

    function fail(text) {
        cleanup();
        h.onError(text);
    }

    /* ---------------- Host ---------------- */
    async function host(name, look) {
        cleanup();
        try { await loadPeer(); } catch { return fail("Couldn't load the online library. Check your internet."); }
        openRoom({ name: cleanName(name, 0), look: cleanLook(look), conn: null, team: 0 }, 0);
    }

    function openRoom(me, attempt) {
        code = Array.from({ length: CODE_LEN }, () => CODE_CHARS[(Math.random() * CODE_CHARS.length) | 0]).join("");
        const p = new window.Peer(PREFIX + code, { debug: 0 });
        peer = p;
        p.on("open", () => {
            if (peer !== p) return;
            role = "host";
            roster = [me];
            sendRoom();
        });
        p.on("connection", (c) => { if (peer === p) onGuest(c); });
        p.on("error", (err) => {
            if (peer !== p) return;
            if (err.type === "unavailable-id" && attempt < 4) {
                peer = null;
                p.destroy();
                return openRoom(me, attempt + 1);           // code taken, try another
            }
            if (err.type === "peer-unavailable") return;
            if (role === "host") return;                     // room is open: signaling trouble doesn't matter
            fail(errText(err));
        });
        p.on("disconnected", () => {
            if (peer === p) setTimeout(() => { if (peer === p && p.disconnected) try { p.reconnect(); } catch { /* ignore */ } }, 1500);
        });
    }

    // Everyone gets the list and their own index in it
    function sendRoom() {
        const players = publicList();
        roster.forEach((r, i) => send(r.conn, { t: "room", code, players, you: i, settings }));
        h.onRoom({ code, role, you: 0, players, settings });
    }

    function deny(c, why) {
        send(c, { t: "deny", why });
        setTimeout(() => { try { c.close(); } catch { /* ignore */ } }, 400);
    }

    function onGuest(c) {
        c.on("data", (m) => {
            if (!m || typeof m !== "object") return;
            const i = roster.findIndex((r) => r.conn === c);
            if (m.t === "hello") {
                if (i >= 0) return;
                if (M && M.st !== "over") return deny(c, "A match is in progress. Join after it ends.");
                if (roster.length >= MAX_PLAYERS) return deny(c, `The room is full (${MAX_PLAYERS} players).`);
                roster.push({ name: cleanName(m.name, roster.length), look: cleanLook(m.look), conn: c, team: smallerTeam() });
                sendRoom();
            } else if (m.t === "team" && i > 0 && !(M && M.st !== "over")) {
                roster[i].team = m.team ? 1 : 0;
                sendRoom();
            } else if (m.t === "look" && i > 0) {
                roster[i].look = cleanLook(m.look);
                sendRoom();
            } else if (m.t === "hit" && M && c.slot != null) {
                applyHit(c.slot, m.to | 0, m.part, m.w, m.m);
            }
        });
        const drop = () => dropGuest(c);
        c.on("close", drop);
        c.on("error", drop);
    }

    function dropGuest(c) {
        if (role !== "host") return;
        const i = roster.findIndex((r) => r.conn === c);
        if (i < 0) return;
        const who = roster[i].name;
        roster.splice(i, 1);
        if (M && c.slot != null && M.p[c.slot] && !M.p[c.slot].gone) {
            M.p[c.slot].gone = true;
            emit({ k: "left", who: c.slot });
            const active = M.p.filter((p) => !p.gone).length;
            if (M.st !== "over" && active < 2) {
                abort(`${who} left. Not enough players to continue.`);
                return;
            }
            broadcast();
        }
        sendRoom();
    }

    // Match can't go on: everyone back to the room
    function abort(text) {
        M = null;
        clearInterval(tickTimer);
        roster.forEach((r) => send(r.conn, { t: "abort", why: text }));
        h.onLeft(text, true);
        sendRoom();
    }

    function setTeam(team) {
        if (role === "host" && roster[0]) { roster[0].team = team ? 1 : 0; sendRoom(); }
        else if (role === "guest") send(hostConn, { t: "team", team: team ? 1 : 0 });
    }

    // Host: random, even split
    function balanceTeams() {
        if (role !== "host") return;
        const order = roster.map((r, i) => i).sort(() => Math.random() - 0.5);
        order.forEach((ri, n) => { roster[ri].team = n % 2; });
        sendRoom();
    }

    function setLook(look) {
        const l = cleanLook(look);
        if (role === "host" && roster[0]) {
            roster[0].look = l;
            sendRoom();
        } else if (role === "guest") {
            send(hostConn, { t: "look", look: l });
        }
    }

    // After a match: everyone back to the room (host can change settings, new players can join)
    function toRoom() {
        if (role !== "host") return;
        M = null;
        clearInterval(tickTimer);
        roster.forEach((r) => send(r.conn, { t: "lobby" }));
        h.onLobby?.();
        sendRoom();
    }

    function setSettings(part) {
        if (role !== "host") return;
        settings = cleanSettings({ ...settings, ...part });
        sendRoom();
    }

    const teamsReady = () => settings.mode !== "teams" || (roster.some((r) => r.team === 0) && roster.some((r) => r.team === 1));

    function startMatch() {
        if (role !== "host" || roster.length < 2 || !teamsReady()) return;
        const now = performance.now();
        const players = publicList();
        roster.forEach((r, i) => { if (r.conn) r.conn.slot = i; });
        M = {
            st: "count",
            goal: settings.goal,
            weapons: settings.weapons,
            mode: settings.mode,
            ammo: settings.ammo,
            winTeam: -1,
            winner: -1,
            countUntil: now + COUNTDOWN_MS,
            players,
            p: players.map(() => ({ hp: MAX_HP, k: 0, d: 0, deadUntil: 0, shieldUntil: now + COUNTDOWN_MS + SHIELD_MS, lastHit: 0, gone: false })),
        };
        const info = { players, goal: M.goal, weapons: M.weapons, mode: M.mode, ammo: M.ammo };
        roster.forEach((r, i) => send(r.conn, { t: "start", ...info, you: i }));
        h.onStart({ ...info, you: 0 });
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

    function applyHit(by, to, part, weapon, mult) {
        const W = WEAPONS[weapon] || WEAPONS.pistol;
        if (!M || M.st !== "play" || !W.dmg[part] || by === to) return;
        if (!M.weapons.includes(W.id)) return;          // weapon not allowed in this match
        const now = performance.now();
        const shooter = M.p[by];
        const target = M.p[to];
        if (!shooter || !target || shooter.gone || target.gone || shooter.deadUntil || target.deadUntil) return;
        // No hits faster than the weapon can fire (fake or doubled messages)
        if (now - shooter.lastHit < W.fireDelay * 0.6) return;
        shooter.lastHit = now;
        if (M.mode === "teams" && M.players[by].team === M.players[to].team) { emit({ k: "friendly", by, to }); return; }
        if (target.shieldUntil > now) { emit({ k: "shield", by, to }); return; }

        const dmg = damage(W.id, part, mult);
        target.hp = Math.max(0, target.hp - dmg);
        emit({ k: "hit", by, to, part, dmg, w: W.id });
        if (target.hp === 0) {
            target.deadUntil = now + RESPAWN_MS;
            target.d++;
            shooter.k++;
            emit({ k: "kill", by, to, part, w: W.id });
            const teamKills = M.players.reduce((n, p, i) => n + (p.team === M.players[by].team ? M.p[i].k : 0), 0);
            if (M.mode === "teams" ? teamKills >= M.goal : shooter.k >= M.goal) {
                M.st = "over";
                M.winner = by;
                if (M.mode === "teams") M.winTeam = M.players[by].team;
                M.p.forEach((p) => { p.deadUntil = 0; });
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
            winTeam: M.winTeam,
            count: M.st === "count" ? left(M.countUntil) : 0,
            p: M.p.map((p) => ({ hp: p.hp, k: p.k, d: p.d, dead: p.deadUntil ? left(p.deadUntil) : 0, shield: left(p.shieldUntil), gone: p.gone ? 1 : 0 })),
        };
    }

    function broadcast() {
        if (!M) return;
        const s = snapshot();
        roster.forEach((r) => send(r.conn, { t: "state", s }));
        h.onState(s);
    }

    function emit(ev) {
        roster.forEach((r) => send(r.conn, { t: "ev", ev }));
        h.onEvent(ev);
    }

    /* ---------------- Guest ---------------- */
    async function join(roomCode, name, look) {
        cleanup();
        code = cleanCode(roomCode);
        try { await loadPeer(); } catch { return fail("Couldn't load the online library. Check your internet."); }
        const p = new window.Peer({ debug: 0 });
        peer = p;
        p.on("open", () => {
            if (peer !== p) return;
            const c = p.connect(PREFIX + code, { reliable: true, serialization: "json" });
            hostConn = c;
            c.on("open", () => send(c, { t: "hello", name: cleanName(name, 1), look: cleanLook(look) }));
            c.on("data", (m) => { if (hostConn === c) onHostMsg(m); });
            const lost = () => {
                if (hostConn !== c) return;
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
            if (peer === p && !role) fail("Couldn't connect to the room. Check the code and make sure all phones are online.");
        }, 15000);
    }

    const cleanPlayers = (list) => (Array.isArray(list) ? list.slice(0, MAX_PLAYERS) : []).map((p, i) => ({
        name: cleanName(p && p.name, i),
        look: cleanLook(p && p.look),
        team: p && p.team ? 1 : 0,
    }));

    function onHostMsg(m) {
        if (!m || typeof m !== "object") return;
        if (m.t === "room") {
            clearTimeout(joinTimer);
            role = "guest";
            lastRoom = { code: cleanCode(m.code) || code, role, you: m.you | 0, players: cleanPlayers(m.players), settings: cleanSettings(m.settings) };
            h.onRoom(lastRoom);
        } else if (m.t === "deny") {
            fail(String(m.why || "The host declined."));
        } else if (m.t === "start") {
            const st = cleanSettings({ goal: m.goal, weapons: m.weapons, mode: m.mode, ammo: m.ammo });
            h.onStart({ players: cleanPlayers(m.players), ...st, you: m.you | 0 });
        } else if (m.t === "state" && m.s) {
            h.onState(m.s);
        } else if (m.t === "ev" && m.ev) {
            h.onEvent(m.ev);
        } else if (m.t === "lobby") {
            h.onLobby?.();
            if (lastRoom) h.onRoom(lastRoom);
        } else if (m.t === "abort") {
            h.onLeft(String(m.why || "The match was stopped."), true);
            if (lastRoom) h.onRoom(lastRoom);
        }
    }

    /* ---------------- Both ---------------- */
    function sendHit(to, part, weapon, mult) {
        if (role === "host") applyHit(0, to, part, weapon, mult);
        else if (role === "guest") send(hostConn, { t: "hit", to, part, w: weapon, m: mult });
    }

    return {
        host,
        join,
        setLook,
        startMatch,
        rematch: startMatch,
        setSettings,
        toRoom,
        setTeam,
        balanceTeams,
        get settings() { return settings; },
        sendHit,
        leave: cleanup,
        get role() { return role; },
        get code() { return code; },
        inviteURL: () => `${location.origin}${location.pathname}?room=${code}`,
    };
}
