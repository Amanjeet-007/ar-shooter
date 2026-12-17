/* =========================================================
   Bluetooth trigger
   - Learns any button: Bluetooth selfie remotes and keyboards send
     key presses (Enter, Volume up, …); Bluetooth game controllers are
     read with the Gamepad API (polled every frame).
   - Two slots: "fire" (hold works, for the SMG) and an optional "alt"
     button with a chosen action (scope / next weapon / reload).
   - Saved on this phone (localStorage).
   ========================================================= */
const STORE = "sz-trigger";
const PAD_DOWN = 0.5;           // analog triggers count as pressed past half way

export const ALT_ACTIONS = [
    { id: "scope", name: "Scope" },
    { id: "next", name: "Next weapon" },
    { id: "reload", name: "Reload" },
];

const KEY_NAMES = {
    AudioVolumeUp: "Volume up", VolumeUp: "Volume up",
    AudioVolumeDown: "Volume down", VolumeDown: "Volume down",
    Enter: "Enter", NumpadEnter: "Enter", " ": "Space", Space: "Space",
    MediaPlayPause: "Play / pause", MediaTrackNext: "Next track", MediaTrackPrevious: "Previous track",
    ArrowUp: "Arrow up", ArrowDown: "Arrow down", ArrowLeft: "Arrow left", ArrowRight: "Arrow right",
    PageUp: "Page up", PageDown: "Page down", Backspace: "Backspace",
};

// Standard controller layout names (Xbox / PlayStation style)
const PAD_NAMES = ["A / ✕", "B / ○", "X / □", "Y / △", "LB / L1", "RB / R1", "LT / L2", "RT / R2",
    "Select", "Start", "Left stick", "Right stick", "D-pad up", "D-pad down", "D-pad left", "D-pad right"];

// Keys that must keep their normal job
const RESERVED = new Set(["Escape", "Tab", "F5", "F12"]);

export function bindingLabel(b) {
    if (!b) return "Not set";
    if (b.type === "pad") return `Controller ${PAD_NAMES[b.button] || `button ${b.button + 1}`}`;
    return KEY_NAMES[b.key] || KEY_NAMES[b.code] || (b.key && b.key.length === 1 ? `Key ${b.key.toUpperCase()}` : b.key || b.code);
}

function load() {
    try {
        const c = JSON.parse(localStorage.getItem(STORE) || "null");
        if (c && typeof c === "object") {
            return { fire: c.fire || null, alt: c.alt || null, altAction: ALT_ACTIONS.some((a) => a.id === c.altAction) ? c.altAction : "scope" };
        }
    } catch { /* ignore */ }
    return { fire: null, alt: null, altAction: "scope" };
}

/*  h.active()        -> true while a match/training is running (presses act on the game)
    h.onFire(down)    -> fire button pressed (true) / released (false)
    h.onAlt(action)   -> second button pressed
    h.onLearn(slot, binding) / h.onTest(slot) / h.onPad(name|null) -> for the setup screen   */
export function makeTrigger(h) {
    const cfg = load();
    let learning = null;          // "fire" | "alt" | null
    let testing = false;          // setup screen open: presses only show feedback
    const padDown = new Map();    // "pad:button" -> pressed last frame

    const save = () => localStorage.setItem(STORE, JSON.stringify(cfg));
    const sameKey = (b, e) => b && b.type === "key" && (b.code ? e.code === b.code : e.key === b.key);
    const samePad = (b, pad, i) => b && b.type === "pad" && b.button === i;

    function bind(slot, b) {
        // One button can't do both jobs
        const other = slot === "fire" ? "alt" : "fire";
        if (cfg[other] && JSON.stringify(cfg[other]) === JSON.stringify(b)) cfg[other] = null;
        cfg[slot] = b;
        learning = null;
        save();
        h.onLearn?.(slot, b);
    }

    function press(slot, down) {
        if (testing) { if (down) h.onTest?.(slot); return; }
        if (!h.active()) return;
        if (slot === "fire") h.onFire(down);
        else if (down) h.onAlt(cfg.altAction);
    }

    window.addEventListener("keydown", (e) => {
        if (learning) {
            if (RESERVED.has(e.key)) { if (e.key === "Escape") { learning = null; h.onLearn?.(null, null); } return; }
            e.preventDefault();
            bind(learning, { type: "key", code: e.code || "", key: e.key || "" });
            return;
        }
        if (e.target && e.target.tagName === "INPUT") return;
        for (const slot of ["fire", "alt"]) {
            if (sameKey(cfg[slot], e)) {
                e.preventDefault();
                e.stopImmediatePropagation();          // the game's own key handler must not fire twice
                if (!e.repeat) press(slot, true);
                return;
            }
        }
    }, true);

    window.addEventListener("keyup", (e) => {
        if (sameKey(cfg.fire, e)) { e.preventDefault(); e.stopImmediatePropagation(); press("fire", false); }
    }, true);

    // Controllers: poll every frame while one is connected
    let polling = false;
    function poll() {
        const pads = navigator.getGamepads ? [...navigator.getGamepads()].filter(Boolean) : [];
        if (!pads.length) { polling = false; return; }
        for (const pad of pads) {
            pad.buttons.forEach((btn, i) => {
                const key = `${pad.index}:${i}`;
                const down = btn.pressed || btn.value > PAD_DOWN;
                const was = padDown.get(key) || false;
                if (down === was) return;
                padDown.set(key, down);
                if (learning && down) { bind(learning, { type: "pad", button: i }); return; }
                if (samePad(cfg.fire, pad, i)) press("fire", down);
                else if (samePad(cfg.alt, pad, i)) { if (down) press("alt", true); }
                else if (!cfg.fire && (i === 7 || i === 0)) press("fire", down);   // RT or A shoots until set up
            });
        }
        requestAnimationFrame(poll);
    }
    function startPolling() {
        if (polling) return;
        polling = true;
        requestAnimationFrame(poll);
    }
    window.addEventListener("gamepadconnected", (e) => { h.onPad?.(e.gamepad.id); startPolling(); });
    window.addEventListener("gamepaddisconnected", () => { h.onPad?.(null); });
    if (navigator.getGamepads && [...navigator.getGamepads()].some(Boolean)) startPolling();

    return {
        get cfg() { return cfg; },
        get learning() { return learning; },
        learn(slot) { learning = slot; startPolling(); },
        stopLearning() { learning = null; },
        setTesting(on) { testing = on; if (!on) learning = null; },
        setAltAction(id) { if (ALT_ACTIONS.some((a) => a.id === id)) { cfg.altAction = id; save(); } },
        clear(slot) { cfg[slot] = null; save(); },
        padName() {
            const p = navigator.getGamepads ? [...navigator.getGamepads()].find(Boolean) : null;
            return p ? p.id : null;
        },
    };
}
