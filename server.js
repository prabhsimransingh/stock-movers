// Local dev server — adapts Node's native http to the Vercel handler shape.
const http = require("http");
const fs   = require("fs");
const path = require("path");
const { URL } = require("url");

const PORT = process.env.PORT || 3000;
const apiHandler = require("./api/movers");

// Shim res to look like Vercel's response helper
function shimRes(res) {
  res.status = function(code) { res.statusCode = code; return res; };
  res.json   = function(data) {
    if (!res.headersSent) res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(data));
    return res;
  };
  return res;
}

// Shim req so req.query is populated (Vercel does this automatically)
function shimReq(req) {
  try {
    const parsed = new URL(req.url, "http://localhost");
    req.query = Object.fromEntries(parsed.searchParams.entries());
  } catch {
    req.query = {};
  }
  return req;
}

const server = http.createServer(async (req, res) => {
  if (req.url.startsWith("/api/movers")) {
    return apiHandler(shimReq(req), shimRes(res));
  }

  // Static files
  const file = req.url === "/" ? "/index.html" : req.url.split("?")[0];
  const filePath = path.join(__dirname, "public", path.normalize(file));
  fs.readFile(filePath, (err, content) => {
    if (err) { res.writeHead(404); return res.end("Not found"); }
    const ext  = path.extname(filePath);
    const type = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" }[ext] || "text/plain";
    res.writeHead(200, { "Content-Type": type });
    res.end(content);
  });
});

server.listen(PORT, () => console.log(`Stock movers running at http://localhost:${PORT}`));
