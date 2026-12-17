/* =========================================================
   Clothing colour: who is who
   - A player's "look" = shirt colour (+ pants colour, optional),
     picked from a palette or scanned with the selfie camera.
   - During a match the torso and thigh pixels of every detected
     person are sampled and compared with each player's look.
   - Colours are compared in CIELAB (close to how eyes judge colour),
     with brightness counting half, so shade and sunlight matter less.
   ========================================================= */

export const SHIRTS = [
    { id: "black", name: "Black", hex: "#1c1c1f" },
    { id: "white", name: "White", hex: "#f1f1ee" },
    { id: "grey", name: "Grey", hex: "#8a8d91" },
    { id: "red", name: "Red", hex: "#d0312d" },
    { id: "orange", name: "Orange", hex: "#f07a1a" },
    { id: "yellow", name: "Yellow", hex: "#f4c430" },
    { id: "green", name: "Green", hex: "#2e8b47" },
    { id: "sky", name: "Sky blue", hex: "#5aaee0" },
    { id: "blue", name: "Blue", hex: "#1f5fbf" },
    { id: "navy", name: "Navy", hex: "#1f2a55" },
    { id: "purple", name: "Purple", hex: "#7b3fa0" },
    { id: "pink", name: "Pink", hex: "#e85d9a" },
    { id: "maroon", name: "Maroon", hex: "#6e1f2a" },
    { id: "brown", name: "Brown", hex: "#6b4a35" },
];

export const PANTS = [
    { id: "", name: "Any", hex: "" },
    { id: "black", name: "Black", hex: "#1c1c1f" },
    { id: "jeans", name: "Blue jeans", hex: "#3d5a80" },
    { id: "navy", name: "Navy", hex: "#1f2a55" },
    { id: "grey", name: "Grey", hex: "#7d8085" },
    { id: "khaki", name: "Khaki", hex: "#c2a878" },
    { id: "white", name: "White", hex: "#ecebe6" },
    { id: "brown", name: "Brown", hex: "#6b4a35" },
    { id: "green", name: "Olive", hex: "#5b6b3a" },
];

const MIN_VIS = 0.5;

/* ---------- colour maths ---------- */
function lin(c) {
    c /= 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}
const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);

export function rgbToLab(r, g, b) {
    const R = lin(r), G = lin(g), B = lin(b);
    const x = (R * 0.4124 + G * 0.3576 + B * 0.1805) / 0.95047;
    const y = R * 0.2126 + G * 0.7152 + B * 0.0722;
    const z = (R * 0.0193 + G * 0.1192 + B * 0.9505) / 1.08883;
    const fx = f(x), fy = f(y), fz = f(z);
    return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

export function hexToRgb(hex) {
    const n = parseInt(String(hex).replace("#", ""), 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export const rgbToHex = (rgb) => "#" + rgb.map((v) => Math.round(v).toString(16).padStart(2, "0")).join("");
export const hexToLab = (hex) => rgbToLab(...hexToRgb(hex));

// Colour difference; brightness counts half (shadows, sun)
export function dist(a, b) {
    const dL = (a[0] - b[0]) * 0.5;
    return Math.hypot(dL, a[1] - b[1], a[2] - b[2]);
}

/* ---------- sampling a person ---------- */
function median(arr) {
    const s = arr.slice().sort((p, q) => p - q);
    return s[s.length >> 1];
}

// Median colour of the sample points (median ignores logos, arms crossing, etc.)
function sampleAt(img, pts) {
    const rs = [], gs = [], bs = [];
    for (const p of pts) {
        const x = Math.round(p.x), y = Math.round(p.y);
        if (x < 0 || y < 0 || x >= img.width || y >= img.height) continue;
        const i = (y * img.width + x) * 4;
        rs.push(img.data[i]);
        gs.push(img.data[i + 1]);
        bs.push(img.data[i + 2]);
    }
    if (rs.length < 4) return null;
    const rgb = [median(rs), median(gs), median(bs)];
    return { rgb, lab: rgbToLab(...rgb), hex: rgbToHex(rgb) };
}

const lerp = (a, b, t) => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });

/*  lm: pose landmarks (normalized), img: ImageData of the same frame
    -> { shirt: {rgb, lab, hex} | null, pants: ... | null }               */
export function sampleBody(lm, img) {
    const W = img.width, H = img.height;
    const P = (i) => ({ x: lm[i].x * W, y: lm[i].y * H, v: lm[i].visibility ?? 1 });
    const ls = P(11), rs = P(12);
    let shirt = null, pants = null;

    if (ls.v > MIN_VIS && rs.v > MIN_VIS) {
        const sw = Math.hypot(ls.x - rs.x, ls.y - rs.y);
        let lh = P(23), rh = P(24);
        if (lh.v < MIN_VIS || rh.v < MIN_VIS) {
            lh = { x: ls.x, y: ls.y + sw * 1.3 };
            rh = { x: rs.x, y: rs.y + sw * 1.3 };
        }
        // 5x5 grid inside the torso, away from the edges (arms, background)
        const pts = [];
        for (let u = 0.25; u <= 0.751; u += 0.125) {
            for (let v = 0.2; v <= 0.801; v += 0.15) {
                pts.push(lerp(lerp(ls, rs, u), lerp(lh, rh, u), v));
            }
        }
        shirt = sampleAt(img, pts);

        // Thighs: hip -> knee, both legs
        const legPts = [];
        for (const [a, b] of [[23, 25], [24, 26]]) {
            const A = P(a), B = P(b);
            if (A.v < MIN_VIS || B.v < MIN_VIS) continue;
            for (const t of [0.3, 0.45, 0.6, 0.75]) legPts.push(lerp(A, B, t));
        }
        if (legPts.length >= 4) pants = sampleAt(img, legPts);
    }
    return { shirt, pants };
}

/*  How far is a seen person from a player's look? Lower = more alike.
    look = { shirt: {lab}, pants: {lab} | null }                          */
export function lookDistance(seen, look) {
    if (!seen.shirt || !look || !look.shirt) return Infinity;
    const ds = dist(seen.shirt.lab, look.shirt.lab);
    if (seen.pants && look.pants) return (ds + 0.6 * dist(seen.pants.lab, look.pants.lab)) / 1.6;
    return ds;
}

// Palette pick -> look entry
export const fromHex = (hex) => (hex ? { lab: hexToLab(hex), hex } : null);
