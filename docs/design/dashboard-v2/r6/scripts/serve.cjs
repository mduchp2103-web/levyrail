// Local stand-in for the dashboard's static site: render.yaml's rewrites, nothing else.
const http = require("http"),
  fs = require("fs"),
  path = require("path");
const root = process.argv[2],
  port = +process.argv[3],
  api = 8787;
const types = {
  ".js": "text/javascript",
  ".css": "text/css",
  ".html": "text/html",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".json": "application/json",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json",
};
http
  .createServer((req, res) => {
    const u = new URL(req.url, "http://x");
    if (
      /^\/(v1|public)\//.test(u.pathname) ||
      u.pathname === "/.well-known/levyrail-receipt-keys.json"
    ) {
      const p = http.request(
        {
          host: "127.0.0.1",
          port: api,
          path: req.url,
          method: req.method,
          headers: { ...req.headers, host: "127.0.0.1:" + port },
        },
        (r) => {
          res.writeHead(r.statusCode, r.headers);
          r.pipe(res);
        },
      );
      p.on("error", () => {
        res.writeHead(502);
        res.end();
      });
      req.pipe(p);
      return;
    }
    let f = path.join(root, path.normalize(u.pathname));
    if (!f.startsWith(root) || !fs.existsSync(f) || fs.statSync(f).isDirectory())
      f = path.join(root, "index.html");
    res.writeHead(200, { "content-type": types[path.extname(f)] || "application/octet-stream" });
    fs.createReadStream(f).pipe(res);
  })
  .listen(port, "127.0.0.1");
