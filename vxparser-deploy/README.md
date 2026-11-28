# VXParser on Railway

This folder deploys the upstream [Mastaaa1987/vxparser](https://github.com/Mastaaa1987/vxparser) as a separate Railway service. It does not add load to the DebridUI Render service and does not connect VXParser to the DebridUI Neon database.

## Railway setup

1. In Railway, create a project and choose **Deploy from GitHub repo**: `cufi12/debridui`.
2. Select the branch containing this change and set the service **Root Directory** to `/vxparser-deploy`.
3. Attach a Railway Volume mounted at `/data`. VXParser stores four SQLite databases and generated cache/playlist/EPG files there; without the volume, this data is lost on redeploy.
4. Add these service variables:
   - `VX_XTREAM_USERNAME`: choose a private Xtream username
   - `VX_XTREAM_PASSWORD`: choose a strong private password
   - `VX_DATA_DIR`: `/data`
   - `PORT`: leave unset so Railway supplies it
   - `VX_PUBLIC_BASE_URL`: after generating the Railway public domain, set it to `https://YOUR-SERVICE.up.railway.app` if `RAILWAY_PUBLIC_DOMAIN` is not automatically available to the app
5. Generate a public domain in **Settings → Networking**. The service listens on Railway's injected `PORT`.
6. Once the service is live, verify:
   - `https://YOUR-SERVICE.up.railway.app/` returns the VXParser root page
   - `https://YOUR-SERVICE.up.railway.app/player_api.php?username=...&password=...` returns Xtream account information
   - `https://YOUR-SERVICE.up.railway.app/player_api.php?username=...&password=...&action=get_live_categories` returns live categories

The first VAVOO channel import and EPG generation run in the background after startup. Initial population can take time. The SQLite files and generated XMLTV/M3U files persist on the attached volume.

## DebridUI

In DebridUI → Settings → IPTV, enter the Railway base URL and the same Xtream username/password. DebridUI constructs the `get.php` playlist and `xmltv.php` EPG URLs.

## Notes

- This deployment pins the upstream source to its current `main` branch at image-build time. Rebuild to pick up upstream updates.
- The upstream VXParser accepts arbitrary credentials by default. This launcher adds credential validation for public Xtream endpoints; do not remove it on an internet-facing deployment.
- Keep the volume mounted at `/data`.
- Railway's Hobby plan currently has a $5/month minimum usage charge with $5 usage credits; usage above the included credits is billed separately.
