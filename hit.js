"use strict";

/* =========================================================
   Hit geometry: pure functions, no DOM.
   Landmarks are MediaPipe Pose's 33 points, normalized 0..1.
   All maths runs in source pixels, so the frame's aspect ratio
   is respected (a circle stays a circle).
   ========================================================= */
(function (root) {
    const VIS = 0.35;                                    // minimum visibility to trust a point
    const HEAD = [0, 2, 5, 7, 8];                        // nose, eyes, ears
    const LIMBS = [[11, 13], [13, 15], [12, 14], [14, 16], [23, 25], [25, 27], [24, 26], [26, 28]];
    const RANK = { head: 3, body: 2, limb: 1 };

    const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
    const seen = (p) => !!p && p.v > VIS;
    const mean = (pts) => ({
        x: pts.reduce((t, p) => t + p.x, 0) / pts.length,
        y: pts.reduce((t, p) => t + p.y, 0) / pts.length,
    });

    function toPx(lm, w, h) {
        return lm.map((p) => ({ x: p.x * w, y: p.y * h, v: p.visibility == null ? 1 : p.visibility }));
    }

    // Distance from point p to segment a-b
    function segDist(p, a, b) {
        const dx = b.x - a.x, dy = b.y - a.y;
        const len2 = dx * dx + dy * dy;
        let t = len2 ? ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2 : 0;
        t = Math.max(0, Math.min(1, t));
        return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
    }

    function inPoly(p, poly) {
        let inside = false;
        for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
            const a = poly[i], b = poly[j];
            if ((a.y > p.y) !== (b.y > p.y) && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
        }
        return inside;
    }

    // Rough size of the person in pixels (about one shoulder width)
    function scaleOf(P) {
        const sw = seen(P[11]) && seen(P[12]) ? dist(P[11], P[12]) : 0;
        const tl = seen(P[11]) && seen(P[23]) ? dist(P[11], P[23]) * 0.6 : 0;
        const tr = seen(P[12]) && seen(P[24]) ? dist(P[12], P[24]) * 0.6 : 0;
        const ears = seen(P[7]) && seen(P[8]) ? dist(P[7], P[8]) * 1.6 : 0;
        return Math.max(sw, tl, tr, ears, 12);
    }

    function head(P, s) {
        const pts = HEAD.map((i) => P[i]).filter(seen);
        if (!pts.length) return null;
        const c = mean(pts);
        const ears = seen(P[7]) && seen(P[8]) ? dist(P[7], P[8]) * 0.8 : 0;
        return { x: c.x, y: c.y, r: Math.max(ears, s * 0.32) };
    }

    // Shoulders + hips as a slightly enlarged quad. Hips out of frame? Guess them below the shoulders.
    function torso(P, s) {
        const ls = P[11], rs = P[12];
        if (!seen(ls) || !seen(rs)) return null;
        const down = s * 1.3;
        const lh = seen(P[23]) ? P[23] : { x: ls.x, y: ls.y + down };
        const rh = seen(P[24]) ? P[24] : { x: rs.x, y: rs.y + down };
        const poly = [ls, rs, rh, lh];
        const c = mean(poly);
        return poly.map((p) => ({ x: c.x + (p.x - c.x) * 1.1, y: c.y + (p.y - c.y) * 1.1 }));
    }

    // Where does point (px, py) hit this person? -> { part, scale } or null
    function classify(lm, px, py, w, h) {
        const P = toPx(lm, w, h);
        const s = scaleOf(P);
        const pt = { x: px, y: py };
        const hd = head(P, s);
        if (hd && dist(pt, hd) <= hd.r) return { part: "head", scale: s };
        const poly = torso(P, s);
        if (poly && inPoly(pt, poly)) return { part: "body", scale: s };
        if (hd && poly) {
            const neck = mean([P[11], P[12]]);
            if (segDist(pt, neck, hd) <= s * 0.15) return { part: "body", scale: s };
        }
        const th = s * 0.15;
        for (const [a, b] of LIMBS) {
            if (seen(P[a]) && seen(P[b]) && segDist(pt, P[a], P[b]) <= th) return { part: "limb", scale: s };
        }
        return null;
    }

    // Several people under the crosshair: the biggest (closest) one is in front and takes the shot.
    // If two are about the same size, the better body part wins.
    function pick(poses, px, py, w, h) {
        const hits = [];
        poses.forEach((lm, index) => {
            if (!lm) return;
            const r = classify(lm, px, py, w, h);
            if (r) hits.push({ index, part: r.part, scale: r.scale });
        });
        if (!hits.length) return null;
        hits.sort((a, b) => b.scale - a.scale);
        let best = hits[0];
        for (const x of hits.slice(1)) {
            if (x.scale * 1.15 >= best.scale && RANK[x.part] > RANK[best.part]) best = x;
        }
        return best;
    }

    // Body centre and size, used to follow the same person from frame to frame
    function center(lm, w, h) {
        const P = toPx(lm, w, h);
        const s = scaleOf(P);
        const poly = torso(P, s);
        if (poly) return { ...mean(poly), s };
        const hd = head(P, s);
        return hd ? { x: hd.x, y: hd.y, s } : null;
    }

    // Point just above the head, for the name tag
    function tagPoint(lm, w, h) {
        const P = toPx(lm, w, h);
        const s = scaleOf(P);
        const hd = head(P, s);
        if (hd) return { x: hd.x, y: hd.y - hd.r * 1.9, s };
        if (seen(P[11]) && seen(P[12])) {
            const m = mean([P[11], P[12]]);
            return { x: m.x, y: m.y - s * 1.2, s };
        }
        return null;
    }

    const api = { classify, pick, center, tagPoint, toPx, segDist, inPoly };
    if (typeof module !== "undefined" && module.exports) module.exports = api;
    else root.Hit = api;
})(typeof window !== "undefined" ? window : globalThis);
