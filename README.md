# Strike Zone AR (v0.4: 4 weapons, sniper scope, online 2–6 players)

Phone camera shooter: point the crosshair at a person, fire, and the game decides
head / body / arm-leg hit using an on-device pose model (MediaPipe Pose, runs in the browser).

## Files
- `index.html`: screens (game HUD, start menu, kill photo gallery)
- `style.css`: HUD, gun, crosshair, animations
- `game.js`: camera, pose model, targets, shooting, sounds, kill photos
- `hit.js`: hit geometry (pure functions: head circle, torso polygon, limb segments)
- `net.js`: online play over PeerJS, 2–6 players; the host is the referee (health, kills, respawns, winner)
- `weapons.js`: weapon table (damage, fire rate, magazine, reload, spread, zoom), shared by phones and host
- `color.js`: clothing colours: palette, colour maths (CIELAB), sampling shirt/pants pixels from a pose

## Run on a computer
```
python -m http.server 5174
```
Open http://localhost:5174. A webcam works. Without one, use **"or test with a video / photo"**,
or add `?src=<image or video URL>` (the file's server must allow CORS).

## Run on a phone
Phone browsers only allow the camera on **HTTPS**. Easiest: host the folder on GitHub Pages,
Netlify or Cloudflare Pages and open the https:// link. A plain `http://192.168.x.x` LAN address
will not get camera access.

## Controls
Tap anywhere or **FIRE** to shoot (hold for the SMG) · weapon buttons · 🔭 scope · keyboard: Space/Enter fire, 1–4 weapon, Z scope, R reload, K skeleton.
Many Bluetooth selfie remotes send Enter, so they can work as a trigger.

## Weapons
| Weapon | Mag | Fire rate | Head / Body / Limb | Notes |
|---|---|---|---|---|
| Pistol | 12 | 220 ms | 100 / 25 / 15 | all-round |
| SMG | 30 | 110 ms, hold | 40 / 12 / 8 | automatic |
| Shotgun | 6 | 850 ms | 100 / 60 / 35 | 9-pellet spread; half damage at mid range, no hit when far |
| Sniper | 5 | 1300 ms | 100 / 75 / 40 | 🔭 3× scope; inaccurate without it |

While scoped, the pose model runs on a square crop of the centre, so people too far away for the
normal view are still found (used only while the people seen are small, since a near person doesn't fit
in the crop). The host checks every hit against this table and the weapon's fire rate.
Training targets respawn after 4 s. Every kill saves a photo (📸 button).

## Roadmap
- v0.2 ✅ 1v1 online: room codes, invite link, names, synced health, 3-2-1 start, 5 s respawn with 1.5 s shield, first to 3/5/10, rematch
- v0.3 ✅ 2–6 players free-for-all, identification by shirt/pants colour (palette or selfie scan), name tags, scoreboard, ranking
- v0.4 ✅ pistol, SMG, shotgun, sniper with 3× scope (zoomed detection finds far people)
- next: Bluetooth trigger, loadouts chosen by the host, ammo pickups
- v0.5: GPS map, zone, loot, central database

## Online (2–6 players)
One player taps **CREATE ROOM** and shares the code or invite link; the others enter the code and tap **JOIN**.
Internet is needed only to connect; after that the phones talk directly, so the best setup is the same WiFi
or one phone's hotspot (with mobile data on).

## Who is who (clothing colour)
In the room every player picks their shirt colour (and pants, optional) or taps **SCAN MY SHIRT** to measure it
with the selfie camera. During the match each phone samples the torso and thigh colours of every person it sees
and matches them to the players' colours (CIELAB distance, smoothed over frames; two people can't be the same player).
- Recognised players get their name, health bar and colour swatch.
- Anyone not recognised gets a grey **?** and shots at them don't count (bystanders are safe).
- With only one opponent left, colours are not needed: anyone in view is the opponent.
- The room warns when two players' shirts are too similar. Bright, different colours work best.
