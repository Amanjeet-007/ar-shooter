# Strike Zone AR (v0.1, training mode)

Phone camera shooter: point the crosshair at a person, fire, and the game decides
head / body / arm-leg hit using an on-device pose model (MediaPipe Pose, runs in the browser).

## Files
- `index.html`: screens (game HUD, start menu, kill photo gallery)
- `style.css`: HUD, gun, crosshair, animations
- `game.js`: camera, pose model, targets, shooting, sounds, kill photos
- `hit.js`: hit geometry (pure functions: head circle, torso polygon, limb segments)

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
Tap anywhere or **FIRE** to shoot · **RELOAD** button · keyboard: Space/Enter fire, R reload, K skeleton.
Many Bluetooth selfie remotes send Enter, so they can work as a trigger.

## Damage
Pistol: 12 rounds, 25 damage. Head ×4 (100, one-shot), body ×1, arms/legs ×0.6.
Targets respawn after 4 s. Every kill saves a photo (📸 button).

## Roadmap
- v0.2: 1v1 online with room codes, names, health sync
- v0.3: 3–6 players, identification by clothing colour, name tags, kill feed
- v0.4: more weapons, sniper zoom, Bluetooth trigger
- v0.5: GPS map, zone, loot, central database
