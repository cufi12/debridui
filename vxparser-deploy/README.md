# VXParser integration

VXParser is started as a local companion process inside the existing DebridUI Render web service. No separate Railway project or paid hosting service is required.

## Render behavior

- The existing Render build runs `vxparser-deploy/render-build.sh`, which checks for Python 3 and Git, fetches upstream VXParser, and installs its Python requirements in a local virtual environment.
- The existing Render start command starts VXParser on loopback port 8080 and Next.js on Render's assigned port.
- VXParser is bound to `127.0.0.1`; it is not exposed as a separate public service. DebridUI proxies its API, EPG, and stream endpoints.
- The internal Xtream credentials default to `debridui/pass` and are only used over loopback. They can be overridden with `VXPARSER_INTERNAL_USERNAME` and `VXPARSER_INTERNAL_PASSWORD`.

## Important limitation of Render Free

Render Free has no persistent disk. VXParser's SQLite databases, imported channel catalog, and generated EPG are stored under `/tmp/debridui-vxparser-data` and are lost when the service restarts or sleeps. VXParser will rebuild its catalog and EPG after the next start, so the first playlist request can take a few minutes. This approach adds no separate hosting bill, but uses memory and CPU on the existing free DebridUI instance and is subject to Render Free's limits.

## Local verification

After deployment, check the Render application logs for the VXParser startup message and then request the IPTV playlist. A temporary 503 while the first catalog refresh runs is expected; the playlist route asks the client to retry.
