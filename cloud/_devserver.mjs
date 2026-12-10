// local test server: static portal + /api/alert with an Ethereal test inbox (not deployed)
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import nodemailer from "nodemailer";
import handler from "./api/alert.js";
const ROOT = path.dirname(fileURLToPath(import.meta.url));
const acct = await nodemailer.createTestAccount();
Object.assign(process.env, { SMTP_HOST: acct.smtp.host, SMTP_PORT: String(acct.smtp.port), SMTP_USER: acct.user, SMTP_PASS: acct.pass, ALERT_COOLDOWN_MIN: "0" });
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json" };
http.createServer(async (req, res) => {
  const url = req.url.split("?")[0];
  if (url === "/api/alert") {
    let raw = ""; for await (const c of req) raw += c;
    const r = { status(c) { res.statusCode = c; return r; }, json(j) { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(j)); console.log("alert ->", JSON.stringify(j)); } };
    return handler({ method: req.method, headers: req.headers, body: raw ? JSON.parse(raw) : {} }, r);
  }
  const p = path.join(ROOT, url === "/" ? "index.html" : url);
  fs.readFile(p, (e, d) => { if (e) { res.statusCode = 404; return res.end("not found"); } res.setHeader("content-type", types[path.extname(p)] || "text/plain"); res.end(d); });
}).listen(3999, () => console.log("dev server on 3999"));
