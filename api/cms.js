import crypto from "node:crypto";

const COOKIE_NAME = "dc_cms_session";
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const OWNER = process.env.CMS_REPO_OWNER || "valeriopdg-boop";
const REPO = process.env.CMS_REPO_NAME || "Xcapital";
const BRANCH = process.env.CMS_BRANCH || "main";
const ARTICLES_DIR = "content/articles";
const MEDIA_DIR = "public/assets/articles";
const MEDIA_PUBLIC = "/assets/articles";

function hmac(value, secret) {
  return crypto.createHmac("sha256", secret).update(value).digest("base64url");
}

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function parseCookies(header = "") {
  const out = {};
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

function makeSessionCookie(password) {
  const exp = String(Date.now() + SESSION_TTL_MS);
  const token = `${exp}.${hmac(exp, password)}`;
  return `${COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`;
}

function clearSessionCookie() {
  return `${COOKIE_NAME}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

function isAuthenticated(req) {
  const secret = process.env.CMS_PASSWORD;
  if (!secret) return false;
  const raw = parseCookies(req.headers.cookie)[COOKIE_NAME];
  if (!raw) return false;
  const [exp, sig] = raw.split(".");
  if (!exp || !sig) return false;
  if (Number(exp) < Date.now()) return false;
  return safeEqual(sig, hmac(exp, secret));
}

function getToken() {
  return process.env.GITHUB_CONTENT_TOKEN || "";
}

async function gh(path, options = {}) {
  const token = getToken();
  const res = await fetch(`https://api.github.com${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "delex-capital-editorial",
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(options.headers || {}),
    },
  });
  if (res.status === 404) return null;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.message || `Errore GitHub (${res.status})`);
  }
  return data;
}

function slugify(text) {
  return String(text || "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 70)
    .replace(/-+$/g, "");
}

function yamlValue(value) {
  const clean = String(value ?? "")
    .replace(/[\r\n]+/g, " ")
    .replace(/\\/g, " ")
    .replace(/"/g, "”")
    .trim();
  return `"${clean}"`;
}

function buildMarkdown({ title, date, excerpt, image, draft, body }) {
  const lines = [
    "---",
    `title: ${yamlValue(title)}`,
    `date: ${yamlValue(date)}`,
    `excerpt: ${yamlValue(excerpt || "")}`,
  ];
  if (image) lines.push(`image: ${yamlValue(image)}`);
  if (draft) lines.push(`draft: true`);
  lines.push("---", "", String(body || "").trim(), "");
  return lines.join("\n");
}

function parseArticleMarkdown(raw, slug, sha) {
  const match = raw.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  const data = {};
  let body = raw;
  if (match) {
    body = match[2];
    for (const line of match[1].split("\n")) {
      const idx = line.indexOf(":");
      if (idx === -1) continue;
      const key = line.slice(0, idx).trim();
      let val = line.slice(idx + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (val === "true") val = true;
      if (val === "false") val = false;
      data[key] = val;
    }
  }
  return {
    slug,
    sha,
    title: data.title || slug,
    date: data.date || "",
    excerpt: data.excerpt || "",
    image: data.image || "",
    draft: data.draft === true,
    body: (body || "").trim(),
  };
}

async function getFileContent(repoPath) {
  const data = await gh(`/repos/${OWNER}/${REPO}/contents/${repoPath}?ref=${encodeURIComponent(BRANCH)}`);
  if (!data || Array.isArray(data)) return null;
  const content = data.content ? Buffer.from(data.content.replace(/\n/g, ""), "base64").toString("utf8") : "";
  return { sha: data.sha, content };
}

async function putFile(repoPath, contentInput, message, sha) {
  const contentB64 = Buffer.isBuffer(contentInput)
    ? contentInput.toString("base64")
    : Buffer.from(contentInput, "utf8").toString("base64");
  const body = {
    message,
    content: contentB64,
    branch: BRANCH,
    committer: { name: "Delex Redazione", email: "info@delexcapital.com" },
  };
  if (sha) body.sha = sha;
  return gh(`/repos/${OWNER}/${REPO}/contents/${repoPath}`, {
    method: "PUT",
    body: JSON.stringify(body),
  });
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  const action = req.query.action || (req.method === "GET" ? "list" : "");

  if (!process.env.CMS_PASSWORD || !getToken()) {
    res.status(503).json({ error: "Area redazione non ancora configurata sul server." });
    return;
  }

  if (action === "login" && req.method === "POST") {
    const pwd = req.body?.password || "";
    if (!safeEqual(pwd, process.env.CMS_PASSWORD)) {
      res.status(401).json({ error: "Password non corretta" });
      return;
    }
    res.setHeader("Set-Cookie", makeSessionCookie(process.env.CMS_PASSWORD));
    res.status(200).json({ ok: true });
    return;
  }

  if (action === "logout" && req.method === "POST") {
    res.setHeader("Set-Cookie", clearSessionCookie());
    res.status(200).json({ ok: true });
    return;
  }

  if (!isAuthenticated(req)) {
    res.status(401).json({ error: "Sessione scaduta: effettua di nuovo l'accesso" });
    return;
  }

  if (req.method !== "GET" && req.headers["x-cms-request"] !== "1") {
    res.status(403).json({ error: "Richiesta non consentita" });
    return;
  }

  try {
    if (action === "list" && req.method === "GET") {
      const files = await gh(`/repos/${OWNER}/${REPO}/contents/${ARTICLES_DIR}?ref=${encodeURIComponent(BRANCH)}`);
      const list = Array.isArray(files) ? files.filter((f) => f.name.endsWith(".md")) : [];
      const articles = [];
      for (const f of list) {
        const slug = f.name.replace(/\.md$/, "");
        const file = await getFileContent(`${ARTICLES_DIR}/${f.name}`);
        if (file) articles.push(parseArticleMarkdown(file.content, slug, file.sha));
      }
      articles.sort((a, b) => String(b.date).localeCompare(String(a.date)));
      res.status(200).json({ articles });
      return;
    }

    if (action === "save" && req.method === "POST") {
      const { title, body, excerpt, image, draft } = req.body || {};
      if (!title || !String(title).trim() || !body || !String(body).trim()) {
        res.status(400).json({ error: "Inserisci almeno titolo e testo dell'articolo" });
        return;
      }
      let date = String(req.body.date || "").slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) date = new Date().toISOString().slice(0, 10);

      let slug = slugify(req.body.originalSlug || req.body.slug || title);
      if (!slug) slug = `articolo-${Date.now()}`;

      let existing = await getFileContent(`${ARTICLES_DIR}/${slug}.md`);
      if (!req.body.originalSlug && existing) {
        let n = 2;
        const base = slug;
        while (existing) {
          slug = `${base}-${n++}`;
          existing = await getFileContent(`${ARTICLES_DIR}/${slug}.md`);
        }
      }

      const finalSha = existing?.sha;
      const markdown = buildMarkdown({ title, date, excerpt, image, draft: Boolean(draft), body });
      await putFile(
        `${ARTICLES_DIR}/${slug}.md`,
        markdown,
        `${draft ? "Bozza articolo" : "Pubblica articolo"}: ${String(title).slice(0, 80)}`,
        finalSha
      );
      res.status(200).json({ ok: true, slug });
      return;
    }

    if (action === "delete" && req.method === "POST") {
      const slug = slugify(req.body?.slug || "");
      if (!slug) {
        res.status(400).json({ error: "Slug non valido" });
        return;
      }
      const existing = await getFileContent(`${ARTICLES_DIR}/${slug}.md`);
      if (!existing) {
        res.status(404).json({ error: "Articolo non trovato" });
        return;
      }
      await gh(`/repos/${OWNER}/${REPO}/contents/${ARTICLES_DIR}/${slug}.md`, {
        method: "DELETE",
        body: JSON.stringify({
          message: `Elimina articolo: ${slug}`,
          sha: existing.sha,
          branch: BRANCH,
          committer: { name: "Delex Redazione", email: "info@delexcapital.com" },
        }),
      });
      res.status(200).json({ ok: true });
      return;
    }

    if (action === "image" && req.method === "POST") {
      const ext = String(req.body?.filename || "").split(".").pop().toLowerCase();
      if (!["jpg", "jpeg", "png", "webp", "gif"].includes(ext)) {
        res.status(400).json({ error: "Formato immagine non valido (usa JPG, PNG, WebP)" });
        return;
      }
      const b64 = String(req.body?.dataBase64 || "");
      const bytes = Buffer.from(b64, "base64");
      if (!bytes.length || bytes.length > 6 * 1024 * 1024) {
        res.status(400).json({ error: "Immagine troppo grande (massimo 6 MB)" });
        return;
      }
      const base = slugify(req.body?.baseName || "copertina") || "copertina";
      const filename = `${Date.now()}-${base}.${ext}`;
      await putFile(
        `${MEDIA_DIR}/${filename}`,
        bytes,
        `Carica immagine articolo: ${filename}`,
        undefined
      );
      res.status(200).json({ ok: true, url: `${MEDIA_PUBLIC}/${filename}` });
      return;
    }

    res.status(404).json({ error: "Azione sconosciuta" });
  } catch (err) {
    res.status(500).json({ error: err.message || "Errore interno" });
  }
}
