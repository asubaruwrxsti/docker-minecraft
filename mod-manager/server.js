const express = require("express");
const multer = require("multer");
const fs = require("fs");
const path = require("path");
const { status: mcStatus } = require("minecraft-server-util");
const Docker = require("dockerode");

const app = express();
const PORT = 3000;
const MODS_DIR = process.env.MODS_DIR || path.resolve(__dirname, "../mods");
const DATA_DIR = process.env.DATA_DIR || "/app/data";
const MC_HOST = process.env.MC_HOST || "mc";
const MC_PORT = parseInt(process.env.MC_PORT || "25565");
const MAX_UPLOAD_FILES = parseInt(process.env.MAX_UPLOAD_FILES || "5000", 10);
const MC_UID = parseInt(process.env.MC_UID || "1000", 10);
const MC_GID = parseInt(process.env.MC_GID || "1000", 10);

const docker = new Docker({ socketPath: "/var/run/docker.sock" });

// Auto-discover the MC container by image name
async function findMcContainer() {
  try {
    const containers = await docker.listContainers({ all: true });
    const mc = containers.find((c) => c.Image.includes("itzg/minecraft-server"));
    if (mc) return docker.getContainer(mc.Id);
  } catch (err) {
    console.error("Docker discovery error:", err.message);
  }
  return null;
}

async function execInContainer(container, cmd) {
  const exec = await container.exec({
    AttachStdout: true,
    AttachStderr: true,
    Tty: true,
    Cmd: cmd,
  });

  const stream = await exec.start({ hijack: true, stdin: false });
  let output = "";

  await new Promise((resolve, reject) => {
    stream.on("data", (chunk) => {
      output += chunk.toString("utf8");
    });
    stream.on("error", reject);
    stream.on("end", resolve);
    stream.on("close", resolve);
  });

  const details = await exec.inspect();
  return { output: output.trim(), exitCode: details.ExitCode };
}

function writeSse(res, event, payload) {
  res.write(`event: ${event}\n`);
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function setOwnership(targetPath) {
  try {
    fs.chownSync(targetPath, MC_UID, MC_GID);
    return true;
  } catch {
    return false;
  }
}

function setOwnershipRecursive(targetPath) {
  if (!fs.existsSync(targetPath)) return { touched: 0, changed: 0 };

  let touched = 0;
  let changed = 0;

  const walk = (p) => {
    touched += 1;
    if (setOwnership(p)) changed += 1;
    const stats = fs.statSync(p);
    if (!stats.isDirectory()) return;

    const entries = fs.readdirSync(p);
    for (const name of entries) {
      walk(path.join(p, name));
    }
  };

  walk(targetPath);
  return { touched, changed };
}

// Ensure mods directory exists
if (!fs.existsSync(MODS_DIR)) {
  fs.mkdirSync(MODS_DIR, { recursive: true });
}

// Multer for mod uploads (to mods dir)
const modStorage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, MODS_DIR),
  filename: (req, file, cb) => cb(null, file.originalname),
});
const modUpload = multer({
  storage: modStorage,
  fileFilter: (req, file, cb) => {
    if (path.extname(file.originalname).toLowerCase() === ".jar") {
      cb(null, true);
    } else {
      cb(new Error("Only .jar files are allowed"));
    }
  },
});

// Multer for general file uploads (to any dir under DATA_DIR)
const fileStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    const dir = path.join(DATA_DIR, req.query.path || "");
    const resolved = path.resolve(dir);
    if (!resolved.startsWith(path.resolve(DATA_DIR))) {
      return cb(new Error("Invalid path"));
    }
    if (!fs.existsSync(resolved)) {
      fs.mkdirSync(resolved, { recursive: true });
      setOwnershipRecursive(resolved);
    }
    cb(null, resolved);
  },
  filename: (req, file, cb) => cb(null, file.originalname),
});
const fileUpload = multer({ storage: fileStorage });
const fileTreeUpload = multer({ storage: multer.memoryStorage() });

app.use(express.static(path.join(__dirname, "public")));
app.use(express.json());

// ---- Server Status ----
app.get("/api/status", async (req, res) => {
  try {
    const result = await mcStatus(MC_HOST, MC_PORT, { timeout: 5000 });
    res.json({
      online: true,
      players: { online: result.players.online, max: result.players.max },
      version: result.version.name,
      motd: result.motd.clean,
      latency: result.roundTripLatency,
    });
  } catch (err) {
    res.json({ online: false, error: err.message });
  }
});

// ---- Restart MC Server ----
app.post("/api/restart", async (req, res) => {
  try {
    const container = await findMcContainer();
    if (!container) return res.status(404).json({ error: "Minecraft container not found" });
    await container.restart();
    res.json({ message: "Server restarting..." });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---- Realtime Logs ----
app.get("/api/logs/stream", async (req, res) => {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  if (typeof res.flushHeaders === "function") res.flushHeaders();

  let logStream;
  const heartbeat = setInterval(() => {
    res.write(": keepalive\n\n");
  }, 15000);
  try {
    const container = await findMcContainer();
    if (!container) {
      writeSse(res, "error", { error: "Minecraft container not found" });
      return res.end();
    }

    writeSse(res, "status", { message: "Connected" });

    logStream = await container.logs({
      stdout: true,
      stderr: true,
      follow: true,
      tail: 300,
      timestamps: false,
    });

    if (Buffer.isBuffer(logStream)) {
      const text = logStream.toString("utf8");
      text
        .split(/\r?\n/)
        .filter(Boolean)
        .forEach((line) => writeSse(res, "log", { line }));
      writeSse(res, "status", { message: "Waiting for live logs..." });
      return;
    }

    logStream.on("data", (chunk) => {
      const text = chunk.toString("utf8");
      text
        .split(/\r?\n/)
        .filter(Boolean)
        .forEach((line) => writeSse(res, "log", { line }));
    });

    logStream.on("error", (err) => {
      writeSse(res, "error", { error: err.message });
      res.end();
    });

    logStream.on("end", () => {
      writeSse(res, "status", { message: "Stream ended" });
      res.end();
    });
  } catch (err) {
    writeSse(res, "error", { error: err.message });
    res.end();
  }

  req.on("close", () => {
    clearInterval(heartbeat);
    if (logStream && typeof logStream.destroy === "function") {
      logStream.destroy();
    }
  });
});

// ---- Run Minecraft Command ----
app.post("/api/command", async (req, res) => {
  try {
    const command = String(req.body.command || "").trim();
    if (!command) return res.status(400).json({ error: "Command is required" });

    const container = await findMcContainer();
    if (!container) return res.status(404).json({ error: "Minecraft container not found" });

    const attempts = [
      ["mc-send-to-console", command],
      ["/usr/local/bin/mc-send-to-console", command],
      ["/usr/bin/mc-send-to-console", command],
      ["rcon-cli", command],
      ["/usr/local/bin/rcon-cli", command],
    ];

    let lastError = "Command helper not found";
    for (const cmd of attempts) {
      try {
        const result = await execInContainer(container, cmd);
        if (result.exitCode === 0) {
          return res.json({
            message: `Command sent: ${command}`,
            output: result.output || "",
            helper: cmd[0],
          });
        }
        lastError = result.output || `Exit code ${result.exitCode}`;
      } catch (err) {
        lastError = err.message;
      }
    }

    return res.status(500).json({ error: `Unable to run command: ${lastError}` });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// ---- Start MC Server ----
app.post("/api/start", async (req, res) => {
  try {
    const container = await findMcContainer();
    if (!container) return res.status(404).json({ error: "Minecraft container not found" });

    const info = await container.inspect();
    if (info?.State?.Running) return res.json({ message: "Server is already running" });

    await container.start();
    res.json({ message: "Server starting..." });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---- Stop MC Server ----
app.post("/api/stop", async (req, res) => {
  try {
    const container = await findMcContainer();
    if (!container) return res.status(404).json({ error: "Minecraft container not found" });

    const info = await container.inspect();
    if (!info?.State?.Running) return res.json({ message: "Server is already stopped" });

    await container.stop();
    res.json({ message: "Server stopping..." });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---- Mods API ----
app.get("/api/mods", (req, res) => {
  const files = fs.readdirSync(MODS_DIR);
  const mods = files
    .filter((f) => f.endsWith(".jar") || f.endsWith(".jar.disabled"))
    .map((f) => {
      const stats = fs.statSync(path.join(MODS_DIR, f));
      return { name: f, size: stats.size, enabled: f.endsWith(".jar"), modified: stats.mtime };
    });
  res.json(mods);
});

app.post("/api/mods", modUpload.array("mod", 20), (req, res) => {
  if (!req.files || req.files.length === 0) return res.status(400).json({ error: "No files uploaded" });
  res.json({ message: `Uploaded ${req.files.length} mod(s)` });
});

app.delete("/api/mods/:name", (req, res) => {
  const filePath = path.join(MODS_DIR, req.params.name);
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: "Not found" });
  fs.unlinkSync(filePath);
  res.json({ message: `Deleted ${req.params.name}` });
});

app.patch("/api/mods/:name/toggle", (req, res) => {
  const name = req.params.name;
  const filePath = path.join(MODS_DIR, name);
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: "Not found" });
  let newName;
  if (name.endsWith(".jar.disabled")) newName = name.replace(".jar.disabled", ".jar");
  else if (name.endsWith(".jar")) newName = name + ".disabled";
  else return res.status(400).json({ error: "Not a mod file" });
  fs.renameSync(filePath, path.join(MODS_DIR, newName));
  res.json({ message: `Renamed to ${newName}` });
});

// ---- File Manager API ----
function safePath(base, rel) {
  const full = path.resolve(base, rel || "");
  if (!full.startsWith(path.resolve(base))) return null;
  return full;
}

function pathTypeName(name) {
  const ext = path.extname(name || "").toLowerCase();
  return ext || "";
}

function copyRecursive(src, dest) {
  const stats = fs.statSync(src);
  if (stats.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src)) {
      copyRecursive(path.join(src, entry), path.join(dest, entry));
    }
    return;
  }
  fs.copyFileSync(src, dest);
}

function sortItems(items, sortBy, sortDir) {
  const direction = sortDir === "desc" ? -1 : 1;

  if (!sortBy || !["name", "size", "modified", "type"].includes(sortBy)) {
    items.sort((a, b) => (a.isDirectory === b.isDirectory ? a.name.localeCompare(b.name) : a.isDirectory ? -1 : 1));
    return;
  }

  items.sort((a, b) => {
    // Keep directories grouped first for Explorer-like behavior.
    if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;

    let cmp = 0;
    if (sortBy === "size") {
      cmp = (a.size || 0) - (b.size || 0);
    } else if (sortBy === "modified") {
      cmp = new Date(a.modified).getTime() - new Date(b.modified).getTime();
    } else if (sortBy === "type") {
      cmp = pathTypeName(a.name).localeCompare(pathTypeName(b.name));
      if (cmp === 0) cmp = a.name.localeCompare(b.name);
    } else {
      cmp = a.name.localeCompare(b.name);
    }

    return cmp * direction;
  });
}

// List directory
app.get("/api/files", (req, res) => {
  const dir = safePath(DATA_DIR, req.query.path);
  if (!dir) return res.status(400).json({ error: "Invalid path" });
  if (!fs.existsSync(dir)) return res.status(404).json({ error: "Directory not found" });
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    const items = entries.map((e) => {
      const stats = fs.statSync(path.join(dir, e.name));
      return {
        name: e.name,
        isDirectory: e.isDirectory(),
        size: stats.size,
        modified: stats.mtime,
      };
    });
    sortItems(items, req.query.sortBy, req.query.sortDir);
    res.json(items);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Read file content
app.get("/api/files/read", (req, res) => {
  const filePath = safePath(DATA_DIR, req.query.path);
  if (!filePath) return res.status(400).json({ error: "Invalid path" });
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    return res.status(400).json({ error: "Not a file" });
  }
  const stats = fs.statSync(filePath);
  if (stats.size > 1024 * 512) return res.status(400).json({ error: "File too large to edit (>512KB)" });
  try {
    const content = fs.readFileSync(filePath, "utf-8");
    res.json({ content, name: path.basename(filePath) });
  } catch {
    res.status(400).json({ error: "Cannot read file (binary?)" });
  }
});

// Save/write file content
app.put("/api/files/write", (req, res) => {
  const filePath = safePath(DATA_DIR, req.body.path);
  if (!filePath) return res.status(400).json({ error: "Invalid path" });
  try {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
      setOwnershipRecursive(dir);
    }
    fs.writeFileSync(filePath, req.body.content || "", "utf-8");
    setOwnership(filePath);
    res.json({ message: `Saved ${path.basename(filePath)}` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Create new file
app.post("/api/files/create", (req, res) => {
  const filePath = safePath(DATA_DIR, req.body.path);
  if (!filePath) return res.status(400).json({ error: "Invalid path" });
  if (fs.existsSync(filePath)) return res.status(409).json({ error: "Already exists" });
  try {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
      setOwnershipRecursive(dir);
    }
    fs.writeFileSync(filePath, "", "utf-8");
    setOwnership(filePath);
    res.json({ message: `Created ${path.basename(filePath)}` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Create new folder
app.post("/api/files/mkdir", (req, res) => {
  const dirPath = safePath(DATA_DIR, req.body.path);
  if (!dirPath) return res.status(400).json({ error: "Invalid path" });
  if (fs.existsSync(dirPath)) return res.status(409).json({ error: "Already exists" });
  try {
    fs.mkdirSync(dirPath, { recursive: true });
    setOwnershipRecursive(dirPath);
    res.json({ message: `Created folder ${path.basename(dirPath)}` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Rename file or folder
app.post("/api/files/rename", (req, res) => {
  const oldPath = safePath(DATA_DIR, req.body.oldPath);
  const newPath = safePath(DATA_DIR, req.body.newPath);
  if (!oldPath || !newPath) return res.status(400).json({ error: "Invalid path" });
  if (!fs.existsSync(oldPath)) return res.status(404).json({ error: "Not found" });
  if (fs.existsSync(newPath)) return res.status(409).json({ error: "Target already exists" });
  try {
    fs.renameSync(oldPath, newPath);
    setOwnershipRecursive(newPath);
    res.json({ message: `Renamed to ${path.basename(newPath)}` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Copy file or folder
app.post("/api/files/copy", (req, res) => {
  const sourcePath = safePath(DATA_DIR, req.body.sourcePath);
  const destPath = safePath(DATA_DIR, req.body.destPath);
  if (!sourcePath || !destPath) return res.status(400).json({ error: "Invalid path" });
  if (!fs.existsSync(sourcePath)) return res.status(404).json({ error: "Not found" });
  if (fs.existsSync(destPath)) return res.status(409).json({ error: "Already exists", conflict: true });

  try {
    const parentDir = path.dirname(destPath);
    if (!fs.existsSync(parentDir)) fs.mkdirSync(parentDir, { recursive: true });
    if (typeof fs.cpSync === "function") {
      fs.cpSync(sourcePath, destPath, { recursive: true });
    } else {
      copyRecursive(sourcePath, destPath);
    }
    setOwnershipRecursive(destPath);
    res.json({ message: `Copied ${path.basename(sourcePath)}` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Move file or folder
app.post("/api/files/move", (req, res) => {
  const sourcePath = safePath(DATA_DIR, req.body.sourcePath);
  const destPath = safePath(DATA_DIR, req.body.destPath);
  if (!sourcePath || !destPath) return res.status(400).json({ error: "Invalid path" });
  if (!fs.existsSync(sourcePath)) return res.status(404).json({ error: "Not found" });
  if (fs.existsSync(destPath)) return res.status(409).json({ error: "Already exists", conflict: true });

  try {
    const parentDir = path.dirname(destPath);
    if (!fs.existsSync(parentDir)) fs.mkdirSync(parentDir, { recursive: true });
    fs.renameSync(sourcePath, destPath);
    setOwnershipRecursive(destPath);
    res.json({ message: `Moved ${path.basename(sourcePath)}` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Delete multiple files or folders
app.post("/api/files/delete-multi", (req, res) => {
  const rawPaths = Array.isArray(req.body.paths) ? req.body.paths : [];
  const deletedErrors = [];
  let deletedCount = 0;

  for (const relPath of rawPaths) {
    const fullPath = safePath(DATA_DIR, relPath);
    if (!fullPath) {
      deletedErrors.push(`Invalid path: ${relPath}`);
      continue;
    }
    if (fullPath === path.resolve(DATA_DIR)) {
      deletedErrors.push(`Skipping root: ${relPath}`);
      continue;
    }
    if (!fs.existsSync(fullPath)) {
      deletedErrors.push(`Not found: ${relPath}`);
      continue;
    }

    try {
      const stats = fs.statSync(fullPath);
      if (stats.isDirectory()) {
        fs.rmSync(fullPath, { recursive: true, force: true });
      } else {
        fs.unlinkSync(fullPath);
      }
      deletedCount += 1;
    } catch (err) {
      deletedErrors.push(`${relPath}: ${err.message}`);
    }
  }

  res.json({ deleted: deletedCount, errors: deletedErrors });
});

// Download a file
app.get("/api/files/download", (req, res) => {
  const filePath = safePath(DATA_DIR, req.query.path);
  if (!filePath) return res.status(400).json({ error: "Invalid path" });
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: "Not found" });

  const stats = fs.statSync(filePath);
  if (stats.isDirectory()) return res.status(400).json({ error: "Cannot download directory" });

  res.download(filePath, path.basename(filePath), (err) => {
    if (err && !res.headersSent) {
      res.status(500).json({ error: err.message });
    }
  });
});

// Delete file or folder
app.delete("/api/files", (req, res) => {
  const filePath = safePath(DATA_DIR, req.query.path);
  if (!filePath || filePath === path.resolve(DATA_DIR)) return res.status(400).json({ error: "Invalid path" });
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: "Not found" });
  const stats = fs.statSync(filePath);
  if (stats.isDirectory()) {
    fs.rmSync(filePath, { recursive: true, force: true });
  } else {
    fs.unlinkSync(filePath);
  }
  res.json({ message: `Deleted ${path.basename(filePath)}` });
});

// Upload files
app.post("/api/files/upload", fileUpload.array("file", MAX_UPLOAD_FILES), (req, res) => {
  if (!req.files || req.files.length === 0) return res.status(400).json({ error: "No files uploaded" });
  for (const f of req.files) {
    setOwnership(f.path);
  }
  res.json({ message: `Uploaded ${req.files.length} file(s)` });
});

// Upload directory tree while preserving relative paths
app.post("/api/files/upload-tree", fileTreeUpload.array("file", MAX_UPLOAD_FILES), (req, res) => {
  const baseDir = safePath(DATA_DIR, req.query.path);
  if (!baseDir) return res.status(400).json({ error: "Invalid path" });

  if (!fs.existsSync(baseDir)) {
    fs.mkdirSync(baseDir, { recursive: true });
    setOwnershipRecursive(baseDir);
  }

  const files = Array.isArray(req.files) ? req.files : [];
  const relPathsRaw = req.body.relPath;
  const relPaths = Array.isArray(relPathsRaw) ? relPathsRaw : relPathsRaw ? [relPathsRaw] : [];
  const dirPathsRaw = req.body.dirPath;
  const dirPaths = Array.isArray(dirPathsRaw) ? dirPathsRaw : dirPathsRaw ? [dirPathsRaw] : [];

  if (files.length === 0 && dirPaths.length === 0) {
    return res.status(400).json({ error: "No files or folders uploaded" });
  }

  let uploaded = 0;
  let createdDirs = 0;
  const errors = [];

  for (const rawDir of dirPaths) {
    const relDir = String(rawDir || "")
      .replace(/\\/g, "/")
      .replace(/^\/+/, "")
      .replace(/^\.\/+/, "")
      .replace(/\/+/g, "/")
      .replace(/\/$/, "");

    if (!relDir) continue;

    const outDir = safePath(baseDir, relDir);
    if (!outDir) {
      errors.push(`Invalid directory path: ${relDir}`);
      continue;
    }

    try {
      if (!fs.existsSync(outDir)) {
        fs.mkdirSync(outDir, { recursive: true });
        setOwnershipRecursive(outDir);
        createdDirs += 1;
      }
    } catch (err) {
      errors.push(`${relDir}: ${err.message}`);
    }
  }

  for (let i = 0; i < files.length; i += 1) {
    const f = files[i];
    const relRaw = String(relPaths[i] || f.originalname || "");
    const rel = relRaw.replace(/\\/g, "/").replace(/^\/+/, "").replace(/^\.\/+/, "");
    if (!rel) {
      errors.push(`Invalid relative path for file index ${i}`);
      continue;
    }

    const outPath = safePath(baseDir, rel);
    if (!outPath) {
      errors.push(`Invalid path: ${rel}`);
      continue;
    }

    try {
      const outDir = path.dirname(outPath);
      if (!fs.existsSync(outDir)) {
        fs.mkdirSync(outDir, { recursive: true });
        setOwnershipRecursive(outDir);
      }
      fs.writeFileSync(outPath, f.buffer);
      setOwnership(outPath);
      uploaded += 1;
    } catch (err) {
      errors.push(`${rel}: ${err.message}`);
    }
  }

  res.json({
    message: `Uploaded ${uploaded} file(s), created ${createdDirs} folder(s)${errors.length ? ` with ${errors.length} error(s)` : ""}`,
    uploaded,
    createdDirs,
    errors,
  });
});

// Repair ownership under DATA_DIR so Minecraft (uid/gid) can write files.
app.post("/api/files/fix-permissions", (req, res) => {
  const rel = typeof req.body?.path === "string" ? req.body.path : "";
  const target = safePath(DATA_DIR, rel);
  if (!target) return res.status(400).json({ error: "Invalid path" });
  if (!fs.existsSync(target)) return res.status(404).json({ error: "Not found" });

  try {
    const result = setOwnershipRecursive(target);
    return res.json({
      message: `Processed ${result.touched} path(s), updated ${result.changed} ownership entry/entries to ${MC_UID}:${MC_GID}`,
      touched: result.touched,
      changed: result.changed,
      uid: MC_UID,
      gid: MC_GID,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.use((err, req, res, next) => {
  if (!(err instanceof multer.MulterError)) return next(err);

  if (err.code === "LIMIT_UNEXPECTED_FILE") {
    return res.status(400).json({
      error: `Upload rejected for field '${err.field || "unknown"}'. Try uploading fewer files at once or increase MAX_UPLOAD_FILES.`,
      code: err.code,
      field: err.field || null,
      maxFiles: MAX_UPLOAD_FILES,
    });
  }

  return res.status(400).json({
    error: err.message,
    code: err.code,
    maxFiles: MAX_UPLOAD_FILES,
  });
});

app.listen(PORT, () => {
  console.log(`Mod Manager running at http://localhost:${PORT}`);
});
