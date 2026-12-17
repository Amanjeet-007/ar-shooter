/* =========================================================
   Weapons: shared by every phone and by the host (referee)
   - dmg: damage per hit part at full power
   - fireDelay: ms between shots (host also uses it against fake fast hits)
   - auto: keeps firing while the trigger is held
   - spread: shotgun pellet ring radius, as a share of the frame's short side
   - range: shotgun only hits people bigger than this (share of short side);
            between range and full it does half damage
   - hipSpread: sniper without the scope fires somewhere in this radius
   - zoom: scope magnification
   - reserve: spare rounds at (re)spawn when ammo is limited (Infinity = never runs out)
   - crate: rounds an ammo crate adds
   ========================================================= */
export const WEAPONS = {
    pistol: {
        id: "pistol", name: "PISTOL", short: "PST", key: "1",
        mag: 12, fireDelay: 220, reloadMs: 1400, reserve: Infinity, crate: 0,
        dmg: { head: 100, body: 25, limb: 15 },
    },
    smg: {
        id: "smg", name: "SMG", short: "SMG", key: "2",
        mag: 30, fireDelay: 110, reloadMs: 2000, auto: true, reserve: 60, crate: 60,
        dmg: { head: 40, body: 12, limb: 8 },
    },
    shotgun: {
        id: "shotgun", name: "SHOTGUN", short: "SG", key: "3",
        mag: 6, fireDelay: 850, reloadMs: 2600, reserve: 12, crate: 12,
        dmg: { head: 100, body: 60, limb: 35 },
        spread: 0.06, range: 0.07, full: 0.12,
    },
    sniper: {
        id: "sniper", name: "SNIPER", short: "SNP", key: "4",
        mag: 5, fireDelay: 1300, reloadMs: 2800, reserve: 10, crate: 10,
        dmg: { head: 100, body: 75, limb: 40 },
        hipSpread: 0.08, zoom: 3,
    },
};

export const WEAPON_LIST = Object.values(WEAPONS);

// Damage the host applies; mult is 1 or 0.5 (shotgun at longer range)
export function damage(weaponId, part, mult) {
    const w = WEAPONS[weaponId] || WEAPONS.pistol;
    const base = w.dmg[part];
    if (!base) return 0;
    return Math.round(base * (mult === 0.5 ? 0.5 : 1));
}
