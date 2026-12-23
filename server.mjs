import { createServer } from "node:http";
import { spawn, execFile } from "node:child_process";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const port = Number(process.env.PORT || 3000);
const apiKey = process.env.RUNNER_API_KEY || "";
const runnerImage = process.env.RUNNER_IMAGE || "cpp-py-runner:local";
const dockerBinary = process.env.DOCKER_BIN || "docker";
const allowedOrigin = process.env.RUNNER_ALLOWED_ORIGIN || "";
const maxConcurrentRuns = Number(process.env.MAX_CONCURRENT_RUNS || 2);
const maxRunsPerMinute = Number(process.env.MAX_RUNS_PER_MINUTE || 20);
const maxRequestBytes = 4 * 1024 * 1024;
const maxOutputBytes = 96 * 1024;
const runTimeoutMs = 50_000;
const rates = new Map();
let activeRuns = 0;
const languages = new Set(["python", "cpp", "rust", "js"]);

if (apiKey.length < 32) {
  throw new Error("RUNNER_API_KEY must contain at least 32 characters. See README.md.");
}
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid PORT.");
if (!Number.isInteger(maxConcurrentRuns) || maxConcurrentRuns < 1 || maxConcurrentRuns > 8) {
  throw new Error("MAX_CONCURRENT_RUNS must be between 1 and 8.");
}

await execFileAsync(dockerBinary, ["image", "inspect", runnerImage], { timeout: 10_000 });
const html = await readFile(new URL("./index.html", import.meta.url));

function sendJson(response, status, payload) {
  const body = Buffer.from(JSON.stringify(payload));
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": body.length,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
  });
  response.end(body);
}

function authorized(request) {
  const authorization = request.headers.authorization || "";
  if (!authorization.startsWith("Bearer ")) return false;
  const supplied = Buffer.from(authorization.slice(7));
  const expected = Buffer.from(apiKey);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

function rateAllowed(address) {
  const now = Date.now();
  const window = rates.get(address);
  if (!window || now - window.startedAt >= 60_000) {
    rates.set(address, { startedAt: now, count: 1 });
    if (rates.size > 4096) {
      for (const [key, value] of rates) {
        if (now - value.startedAt >= 60_000) rates.delete(key);
      }
    }
    return true;
  }
  if (window.count >= maxRunsPerMinute) return false;
  window.count += 1;
  return true;
}

async function readJson(request) {
  const chunks = [];
  let total = 0;
  for await (const chunk of request) {
    total += chunk.length;
    if (total > maxRequestBytes) throw Object.assign(new Error("Request body exceeds 4 MB."), { status: 413 });
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw Object.assign(new Error("Request body must be valid JSON."), { status: 400 });
  }
}

function validatePayload(payload) {
  if (!payload || typeof payload !== "object" || !languages.has(payload.language)) {
    throw Object.assign(new Error("Choose Python, C++, Rust, or JavaScript."), { status: 400 });
  }
  if (!Array.isArray(payload.files) || payload.files.length < 1 || payload.files.length > 16) {
    throw Object.assign(new Error("Provide between 1 and 16 project files."), { status: 400 });
  }
  const names = new Set();
  let totalBytes = 0;
  const files = payload.files.map(file => {
    if (!file || typeof file.name !== "string" || typeof file.content !== "string") {
      throw Object.assign(new Error("Each project file needs a name and text content."), { status: 400 });
    }
    const segments = file.name.split("/");
    if (
      file.name.length > 160 ||
      file.name.startsWith("/") ||
      file.name.includes("\\") ||
      segments.length > 6 ||
      segments.some(segment => !segment || segment === "." || segment === ".." || !/^[A-Za-z0-9._-]+$/.test(segment))
    ) {
      throw Object.assign(new Error(`Invalid project file path: ${file.name}`), { status: 400 });
    }
    if (names.has(file.name)) throw Object.assign(new Error(`Duplicate project file: ${file.name}`), { status: 400 });
    names.add(file.name);
    const bytes = Buffer.byteLength(file.content, "utf8");
    if (bytes > 256 * 1024) throw Object.assign(new Error(`${file.name} exceeds 256 KB.`), { status: 413 });
    totalBytes += bytes;
    return { name: file.name, content: file.content };
  });
  if (totalBytes > 512 * 1024) throw Object.assign(new Error("Project sources exceed 512 KB."), { status: 413 });
  if (typeof payload.stdin !== "string" || Buffer.byteLength(payload.stdin, "utf8") > 64 * 1024) {
    throw Object.assign(new Error("Standard input must be text under 64 KB."), { status: 400 });
  }
  return { language: payload.language, files, stdin: payload.stdin };
}

function dockerArguments(language, containerName) {
  return [
    "run", "--rm", "--interactive", "--name", containerName,
    "--network", "none",
    "--read-only",
    "--tmpfs", "/tmp:rw,exec,nosuid,nodev,size=128m,mode=1777",
    "--memory", "512m",
    "--memory-swap", "512m",
    "--cpus", "1",
    "--pids-limit", "64",
    "--ulimit", "core=0",
    "--ulimit", "nofile=64:64",
    "--ulimit", "fsize=67108864:67108864",
    "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges:true",
    "--user", "65534:65534",
    "--env", "PYTHONDONTWRITEBYTECODE=1",
    "--env", "PYTHONUNBUFFERED=1",
    runnerImage,
    language,
  ];
}

function killContainer(containerName) {
  const cleanup = spawn(dockerBinary, ["rm", "--force", "--volumes", containerName], { stdio: "ignore" });
  cleanup.on("error", () => {});
}

function runInContainer(payload) {
  return new Promise((resolve, reject) => {
    const containerName = `cpp-py-job-${randomUUID()}`;
    const child = spawn(dockerBinary, dockerArguments(payload.language, containerName), {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const stdout = [];
    const stderr = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let outputTruncated = false;
    let settled = false;
    let timedOut = false;
    const startedAt = Date.now();
    const timeout = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
      killContainer(containerName);
    }, runTimeoutMs);

    const collect = (target, chunk, kind) => {
      const current = kind === "stdout" ? stdoutBytes : stderrBytes;
      const remaining = maxOutputBytes - current;
      if (remaining > 0) target.push(chunk.subarray(0, remaining));
      if (kind === "stdout") stdoutBytes += chunk.length;
      else stderrBytes += chunk.length;
      if (chunk.length > remaining) {
        outputTruncated = true;
        child.kill("SIGKILL");
        killContainer(containerName);
      }
    };
    child.stdout.on("data", chunk => collect(stdout, chunk, "stdout"));
    child.stderr.on("data", chunk => collect(stderr, chunk, "stderr"));
    child.on("error", error => {
      clearTimeout(timeout);
      if (settled) return;
      settled = true;
      reject(error);
    });
    child.on("close", code => {
      clearTimeout(timeout);
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(stdout).toString("utf8");
      if (outputTruncated) {
        resolve({
          stdout: raw.slice(0, 64 * 1024),
          stderr: Buffer.concat(stderr).toString("utf8").slice(0, 64 * 1024),
          exitCode: code ?? 137,
          timedOut,
          outputTruncated: true,
          durationMs: Date.now() - startedAt,
        });
        return;
      }
      let result;
      try {
        result = JSON.parse(raw);
      } catch {
        const detail = Buffer.concat(stderr).toString("utf8").trim();
        reject(new Error(detail || `Execution container exited unexpectedly (${code ?? "unknown"}).`));
        return;
      }
      resolve({ ...result, durationMs: Date.now() - startedAt });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(payload));
  });
}

const server = createServer(async (request, response) => {
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; frame-src https://www.youtube-nocookie.com; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'");

  const origin = request.headers.origin;
  if (origin && allowedOrigin && origin === allowedOrigin) {
    response.setHeader("Access-Control-Allow-Origin", allowedOrigin);
    response.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    response.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
    response.setHeader("Vary", "Origin");
  }
  if (request.method === "OPTIONS" && request.url?.startsWith("/api/")) {
    if (!origin || !allowedOrigin || origin !== allowedOrigin) {
      sendJson(response, 403, { error: "Origin is not allowed." });
      return;
    }
    response.writeHead(204, { "Cache-Control": "no-store" });
    response.end();
    return;
  }

  if (request.method === "GET" && request.url === "/api/health") {
    sendJson(response, 200, { status: "ok", languages: [...languages] });
    return;
  }
  if (request.method === "GET" && request.url === "/favicon.ico") {
    response.writeHead(204, { "Cache-Control": "public, max-age=86400" });
    response.end();
    return;
  }
  if (request.method === "GET" && (request.url === "/" || request.url === "/index.html")) {
    response.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Length": html.length,
      "Cache-Control": "no-store",
    });
    response.end(html);
    return;
  }
  if (request.method !== "POST" || request.url !== "/api/execute") {
    sendJson(response, 404, { error: "Not found." });
    return;
  }
  if (!authorized(request)) {
    sendJson(response, 401, { error: "Runner key is missing or invalid." });
    return;
  }
  if (!rateAllowed(request.socket.remoteAddress || "unknown")) {
    sendJson(response, 429, { error: "Rate limit reached. Try again in a minute." });
    return;
  }
  if (activeRuns >= maxConcurrentRuns) {
    sendJson(response, 429, { error: "All runner slots are busy. Try again shortly." });
    return;
  }

  activeRuns += 1;
  try {
    const payload = validatePayload(await readJson(request));
    const result = await runInContainer(payload);
    sendJson(response, 200, result);
  } catch (error) {
    sendJson(response, error.status || 500, {
      error: error.status ? error.message : "The isolated runner failed to start.",
      detail: error.status ? undefined : error.message.slice(0, 240),
    });
  } finally {
    activeRuns -= 1;
  }
});

server.requestTimeout = 10_000;
server.headersTimeout = 12_000;
server.listen(port, "0.0.0.0", () => {
  console.log(`cpp-py runner listening on port ${port}; runner image: ${runnerImage}`);
});

function shutdown() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 5000).unref();
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
