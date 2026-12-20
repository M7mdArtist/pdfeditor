require('dotenv').config();

const express = require('express');
const multer = require('multer');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const MAX_FILE_SIZE_MB = Number(process.env.MAX_FILE_SIZE_MB) || 80;
const JSON_BODY_LIMIT = process.env.JSON_BODY_LIMIT || '5mb';
const CORS_ORIGIN = process.env.CORS_ORIGIN || '*';

const STORAGE_ROOT = path.isAbsolute(process.env.STORAGE_DIR || '')
  ? process.env.STORAGE_DIR
  : path.join(__dirname, process.env.STORAGE_DIR || 'uploads');

const PROJECTS_DIR = path.join(STORAGE_ROOT, 'projects');
fs.mkdirSync(PROJECTS_DIR, { recursive: true });

app.use(
  cors({
    origin: CORS_ORIGIN === '*' ? true : CORS_ORIGIN.split(',').map(s => s.trim()),
  }),
);
app.use(express.json({ limit: JSON_BODY_LIMIT }));
app.use(express.static(path.join(__dirname, 'public')));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_SIZE_MB * 1024 * 1024 },
});

function sanitizeId(id) {
  return String(id || '').replace(/[^a-zA-Z0-9_-]/g, '');
}

function projectDir(projectId) {
  return path.join(PROJECTS_DIR, sanitizeId(projectId));
}

function metaPath(projectId) {
  return path.join(projectDir(projectId), 'meta.json');
}

function readMeta(projectId) {
  const file = metaPath(projectId);
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeMeta(projectId, meta) {
  fs.writeFileSync(metaPath(projectId), JSON.stringify(meta, null, 2), 'utf8');
}

function safeFileStat(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const st = fs.statSync(filePath);
  return { size: st.size, updatedAt: st.mtime.toISOString() };
}

function buildProjectSummary(meta) {
  const dir = projectDir(meta.id);
  const originalFile = 'original.pdf';
  const backupFile = 'backup.pdf';
  const originalStat = safeFileStat(path.join(dir, originalFile));
  const backupStat = safeFileStat(path.join(dir, backupFile));

  const versions = (meta.versions || [])
    .map(v => {
      const st = safeFileStat(path.join(dir, v.filename));
      return st ? { ...v, ...st } : null;
    })
    .filter(Boolean);

  const latest = versions.length > 0 ? versions[versions.length - 1] : null;
  const latestFilename = latest ? latest.filename : backupStat ? backupFile : originalFile;

  return {
    id: meta.id,
    name: meta.name,
    createdAt: meta.createdAt,
    latestVersion: meta.latestVersion || 0,
    latestFilename,
    original: originalStat ? { filename: originalFile, ...originalStat } : null,
    backup: backupStat ? { filename: backupFile, ...backupStat } : null,
    versions,
  };
}

app.get('/api/projects', (req, res) => {
  const dirs = fs.readdirSync(PROJECTS_DIR, { withFileTypes: true });
  const projects = [];
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const meta = readMeta(d.name);
    if (meta) projects.push(buildProjectSummary(meta));
  }
  projects.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  res.json({ projects });
});

app.post(
  '/api/projects/save',
  upload.fields([
    { name: 'editedFile', maxCount: 1 },
    { name: 'originalFile', maxCount: 1 },
  ]),
  (req, res) => {
    try {
      const editedBuf = req.files?.editedFile?.[0]?.buffer;
      if (!editedBuf) {
        return res.status(400).json({ error: 'Edited PDF file is required.' });
      }

      const mode = req.body.mode === 'backup' ? 'backup' : 'manual';
      let projectId = sanitizeId(req.body.projectId);
      let meta = projectId ? readMeta(projectId) : null;

      if (!meta) {
        projectId = 'proj_' + crypto.randomBytes(6).toString('hex');
        const dir = projectDir(projectId);
        fs.mkdirSync(dir, { recursive: true });

        const rawName = String(req.body.projectName || '').trim();
        const projectName = rawName.slice(0, 120) || 'Untitled Project';

        const origBuf = req.files?.originalFile?.[0]?.buffer || editedBuf;
        fs.writeFileSync(path.join(dir, 'original.pdf'), origBuf);

        meta = {
          id: projectId,
          name: projectName,
          createdAt: new Date().toISOString(),
          latestVersion: 0,
          versions: [],
        };
      }

      const dir = projectDir(projectId);
      if (!fs.existsSync(path.join(dir, 'original.pdf')) && req.files?.originalFile?.[0]?.buffer) {
        fs.writeFileSync(path.join(dir, 'original.pdf'), req.files.originalFile[0].buffer);
      }

      if (mode === 'backup') {
        fs.writeFileSync(path.join(dir, 'backup.pdf'), editedBuf);
        writeMeta(projectId, meta);
        return res.json({
          mode: 'backup',
          project: buildProjectSummary(meta),
        });
      }

      const nextVersion = (meta.latestVersion || 0) + 1;
      const filename = `V${nextVersion}.pdf`;
      fs.writeFileSync(path.join(dir, filename), editedBuf);
      fs.writeFileSync(path.join(dir, 'backup.pdf'), editedBuf);

      meta.latestVersion = nextVersion;
      meta.versions.push({
        version: nextVersion,
        label: `V${nextVersion}`,
        filename,
        savedAt: new Date().toISOString(),
      });

      writeMeta(projectId, meta);
      return res.json({
        mode: 'manual',
        savedFilename: filename,
        project: buildProjectSummary(meta),
      });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to save project on server.' });
    }
  },
);

app.get('/api/projects/:id/files/:filename', (req, res) => {
  const projectId = sanitizeId(req.params.id);
  const meta = readMeta(projectId);
  if (!meta) return res.status(404).json({ error: 'Project not found.' });

  const requested = path.basename(req.params.filename || '');
  const allowed = new Set(['original.pdf', 'backup.pdf', ...(meta.versions || []).map(v => v.filename)]);

  if (!allowed.has(requested)) {
    return res.status(400).json({ error: 'File name is not allowed.' });
  }

  const fullPath = path.join(projectDir(projectId), requested);
  if (!fs.existsSync(fullPath)) {
    return res.status(404).json({ error: 'File not found.' });
  }

  if (req.query.download === '1') {
    res.download(fullPath, `${meta.name}_${requested}`);
  } else {
    res.setHeader('Content-Type', 'application/pdf');
    fs.createReadStream(fullPath).pipe(res);
  }
});

app.delete('/api/projects/:id', (req, res) => {
  const projectId = sanitizeId(req.params.id);
  const dir = projectDir(projectId);
  if (!fs.existsSync(dir)) {
    return res.status(404).json({ error: 'Project not found.' });
  }
  fs.rmSync(dir, { recursive: true, force: true });
  res.json({ ok: true });
});

app.listen(PORT, HOST, () => {
  console.log(`PDF Studio running at http://${HOST}:${PORT}`);
});
