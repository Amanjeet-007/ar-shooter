/* =========================================================
   Motion sensors
   - heading / pitch of the back camera (where the phone points),
     from the device orientation; used to place ammo crates in the
     real world around the player
   - gun sway from the rotation rate (always on when sensors exist)
   - motion controls (optional): flick the phone down = reload,
     twist it like a steering wheel = next weapon
   ========================================================= */
const STORE = "sz-motion";
const FLICK = 320;          // deg/s around the phone's side axis (tilt top edge quickly)
const TWIST = 320;          // deg/s around the screen axis (steering-wheel twist)
const GESTURE_GAP = 900;    // ms between two gestures

const rad = Math.PI / 180;

/*  Camera direction from alpha/beta/gamma (W3C rotation order Z-X'-Y'').
    The back camera looks along the device's -Z axis. World: x east, y north, z up.
    -> heading (deg, clockwise, 0..360) and pitch (deg, up positive)                  */
export function cameraDirection(alpha, beta, gamma) {
    const ca = Math.cos(alpha * rad), sa = Math.sin(alpha * rad);
    const sb = Math.sin(beta * rad), cb = Math.cos(beta * rad);
    const cg = Math.cos(gamma * rad), sg = Math.sin(gamma * rad);
    const x = -ca * sg - sa * sb * cg;
    const y = -sa * sg + ca * sb * cg;
    const z = -cb * cg;
    const heading = (Math.atan2(x, y) / rad + 360) % 360;
    const pitch = Math.asin(Math.max(-1, Math.min(1, z))) / rad;
    return { heading, pitch };
}

// Shortest signed angle from a to b, in -180..180
export const angleDiff = (a, b) => ((b - a + 540) % 360) - 180;

export function makeMotion(h) {
    const st = {
        ok: false,              // orientation events are arriving
        heading: 0,
        pitch: 0,
        swayX: 0,
        swayY: 0,
        swayR: 0,
        gestures: localStorage.getItem(STORE) === "on",
    };
    let lastGesture = 0;
    let listening = false;

    function onOrient(e) {
        if (e.alpha == null || e.beta == null || e.gamma == null) return;
        const d = cameraDirection(e.alpha, e.beta, e.gamma);
        // Light smoothing; heading wraps around 360
        if (!st.ok) { st.heading = d.heading; st.pitch = d.pitch; }
        st.heading = (st.heading + angleDiff(st.heading, d.heading) * 0.5 + 360) % 360;
        st.pitch += (d.pitch - st.pitch) * 0.5;
        st.ok = true;
    }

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
        window.addEventListener("deviceorientation", onOrient);
        window.addEventListener("devicemotion", onMotion);
    }

    return {
        st,
        // iPhone asks for permission (must be called from a tap); others just start listening
        request() {
            if (listening) return Promise.resolve(true);
            const asks = [window.DeviceOrientationEvent, window.DeviceMotionEvent].filter((E) => E && typeof E.requestPermission === "function");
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
