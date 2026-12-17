/* =========================================================
   Motion sensors
   - gun sway from the rotation rate (always on when sensors exist)
   - motion controls (optional): flick the phone down = reload,
     twist it like a steering wheel = next weapon
   ========================================================= */
const STORE = "sz-motion";
const FLICK = 320;          // deg/s around the phone's side axis (tilt top edge quickly)
const TWIST = 320;          // deg/s around the screen axis (steering-wheel twist)
const GESTURE_GAP = 900;    // ms between two gestures

export function makeMotion(h) {
    const st = {
        swayX: 0,
        swayY: 0,
        swayR: 0,
        gestures: localStorage.getItem(STORE) === "on",
    };
    let lastGesture = 0;
    let listening = false;

    function onMotion(e) {
        const r = e.rotationRate;
        if (!r) return;
        const a = r.alpha || 0, b = r.beta || 0, g = r.gamma || 0;
        // Gun lags behind the phone's movement
        st.swayX += (-g * 0.06 - st.swayX) * 0.15;
        st.swayY += (b * 0.05 - st.swayY) * 0.15;
        st.swayR += (-a * 0.02 - st.swayR) * 0.15;
        if (!st.gestures || !h.active()) return;
        const now = performance.now();
        if (now - lastGesture < GESTURE_GAP) return;
        if (Math.abs(b) > FLICK && Math.abs(b) > Math.abs(a)) { lastGesture = now; h.onFlick(); }
        else if (Math.abs(a) > TWIST) { lastGesture = now; h.onTwist(); }
    }

    function listen() {
        if (listening) return;
        listening = true;
        window.addEventListener("devicemotion", onMotion);
    }

    return {
        st,
        // iPhone asks for permission (must be called from a tap); others just start listening
        request() {
            if (listening) return Promise.resolve(true);
            const asks = [window.DeviceMotionEvent].filter((E) => E && typeof E.requestPermission === "function");
            if (!asks.length) { listen(); return Promise.resolve(true); }
            return Promise.all(asks.map((E) => E.requestPermission().catch(() => "denied")))
                .then((r) => { const ok = r.every((x) => x === "granted"); if (ok) listen(); return ok; });
        },
        setGestures(on) {
            st.gestures = on;
            localStorage.setItem(STORE, on ? "on" : "off");
        },
        decay() {           // sway settles when no motion events (desktop)
            st.swayX *= 0.9;
            st.swayY *= 0.9;
            st.swayR *= 0.9;
        },
    };
}
