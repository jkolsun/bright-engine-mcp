// 2026-12-19 — Brain tools. Read/write access to ONE repo (BRAIN_REPO, default
// jkolsun/ba-brain) so claude.ai and Claude Code share the same brain.
// Safeguards: writes refused under raw/ and .git, path traversal refused,
// content that looks like a secret (API keys, card numbers) refused, every
// write is a git commit (fully undoable with brainHistory + a revert).
import { Octokit } from "@octokit/rest";

const token = process.env.BRAIN_GITHUB_TOKEN || process.env.GITHUB_TOKEN;
const octokit = new Octokit({ auth: token });
const [bOwner, bRepo] = (process.env.BRAIN_REPO || "jkolsun/ba-brain").split("/");
const bBranch = process.env.BRAIN_BRANCH || "main";

function cleanPath(p: string): string {
  const path = (p || "").trim().replace(/^\/+/, "").replace(/\/+$/, "");
  if (path.split("/").some((s) => s === ".." || s === "." )) throw new Error("Path may not contain . or .. segments");
  return path;
}

function assertWritable(path: string) {
  if (!path) throw new Error("Path required");
  if (path.startsWith("raw/") || path === "raw") throw new Error("raw/ is the untouched record and can't be written through this tool");
  if (path.startsWith(".git")) throw new Error(".git is not writable");
  if (!/\.(md|txt|json|csv|ya?ml)$/i.test(path)) throw new Error("Only .md, .txt, .json, .csv, .yml files can be written");
}

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/\b(sk|rk)_(live|test)_[A-Za-z0-9]{16,}/, "Stripe key"],
  [/\bgh[pousr]_[A-Za-z0-9]{30,}/, "GitHub token"],
  [/\bgithub_pat_[A-Za-z0-9_]{30,}/, "GitHub token"],
  [/\bsk-ant-[A-Za-z0-9\-_]{20,}/, "Anthropic key"],
  [/\bAKIA[0-9A-Z]{16}\b/, "AWS key"],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, "private key"],
  [/\b(AC|SK)[0-9a-f]{32}\b/, "Twilio account/key ID (GitHub blocks these)"],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/, "Slack token"],
];

function luhn(digits: string): boolean {
  let sum = 0, alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48;
    if (alt) { n *= 2; if (n > 9) n -= 9; }
    sum += n; alt = !alt;
  }
  return sum % 10 === 0;
}

function assertNoSecrets(text: string) {
  for (const [re, label] of SECRET_PATTERNS) {
    if (re.test(text)) throw new Error(`Refused: content looks like it contains a ${label}. Remove it and try again.`);
  }
  // Card numbers: 13–19 digits (spaces/dashes allowed) that pass the Luhn check.
  for (const m of text.matchAll(/\b\d(?:[ -]?\d){12,18}\b/g)) {
    const d = m[0].replace(/\D/g, "");
    if (d.length >= 13 && d.length <= 19 && /^[3-6]/.test(d) && luhn(d)) {
      throw new Error("Refused: content looks like it contains a card number. Remove it and try again.");
    }
  }
}

async function getSha(path: string): Promise<string | undefined> {
  try {
    const { data } = await octokit.repos.getContent({ owner: bOwner, repo: bRepo, path, ref: bBranch });
    if (!Array.isArray(data) && data.type === "file") return data.sha;
  } catch (e: any) {
    if (e.status !== 404) throw e;
  }
  return undefined;
}

export async function brainRead(p: string): Promise<string> {
  const path = cleanPath(p);
  const { data } = await octokit.repos.getContent({ owner: bOwner, repo: bRepo, path, ref: bBranch });
  if (Array.isArray(data)) {
    return data.map((i) => `${i.type === "dir" ? "📁" : "📄"} ${i.path}`).join("\n") || "Empty directory";
  }
  if (data.type !== "file") throw new Error(`"${path}" is not a file`);
  return Buffer.from((data as any).content, "base64").toString("utf-8");
}

async function tree(): Promise<Array<{ path: string; sha: string; size: number }>> {
  const { data } = await octokit.git.getTree({ owner: bOwner, repo: bRepo, tree_sha: bBranch, recursive: "true" });
  return data.tree
    .filter((t) => t.type === "blob" && t.path && t.sha)
    .map((t) => ({ path: t.path!, sha: t.sha!, size: t.size ?? 0 }));
}

export async function brainList(prefix = ""): Promise<string> {
  const p = cleanPath(prefix);
  const files = (await tree()).filter((f) => !p || f.path === p || f.path.startsWith(p + "/"));
  return files.map((f) => `${f.path} (${f.size}B)`).join("\n") || "No files";
}

const blobCache = new Map<string, string>();
async function blobText(sha: string): Promise<string> {
  const hit = blobCache.get(sha);
  if (hit !== undefined) return hit;
  const { data } = await octokit.git.getBlob({ owner: bOwner, repo: bRepo, file_sha: sha });
  const text = Buffer.from(data.content, "base64").toString("utf-8");
  blobCache.set(sha, text);
  return text;
}

export async function brainSearch(query: string, prefix = "", includeRaw = false, limit = 60): Promise<string> {
  const p = cleanPath(prefix);
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) throw new Error("Query required");
  const files = (await tree()).filter(
    (f) =>
      /\.(md|txt|csv|json|ya?ml)$/i.test(f.path) &&
      (!p || f.path.startsWith(p + "/") || f.path === p) &&
      (includeRaw || !f.path.startsWith("raw/")) &&
      f.size < 2_000_000
  );
  const out: string[] = [];
  for (const f of files) {
    const text = await blobText(f.sha);
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i].toLowerCase();
      if (words.every((w) => l.includes(w))) {
        out.push(`${f.path}:${i + 1}: ${lines[i].slice(0, 300)}`);
        if (out.length >= limit) return out.join("\n") + `\n…(limit ${limit} reached)`;
      }
    }
  }
  return out.join("\n") || `No lines contain all of: ${words.join(", ")}`;
}

export async function brainWrite(p: string, content: string, message: string): Promise<string> {
  const path = cleanPath(p);
  assertWritable(path);
  assertNoSecrets(content);
  const sha = await getSha(path);
  const { data } = await octokit.repos.createOrUpdateFileContents({
    owner: bOwner, repo: bRepo, branch: bBranch, path,
    message: message || `brain: update ${path}`,
    content: Buffer.from(content, "utf-8").toString("base64"),
    sha,
  });
  return `${sha ? "Updated" : "Created"} ${path} — commit ${data.commit.sha?.slice(0, 7)}`;
}

export async function brainAppend(p: string, text: string, message: string): Promise<string> {
  const path = cleanPath(p);
  assertWritable(path);
  assertNoSecrets(text);
  let current = "";
  try { current = await brainRead(path); } catch (e: any) { if (e.status !== 404) throw e; }
  const next = current ? current.replace(/\n*$/, "\n") + text.replace(/\n*$/, "\n") : text.replace(/\n*$/, "\n");
  return brainWrite(path, next, message || `brain: append to ${path}`);
}

export async function brainHistory(p = "", count = 20): Promise<string> {
  const path = cleanPath(p);
  const { data } = await octokit.repos.listCommits({
    owner: bOwner, repo: bRepo, sha: bBranch, per_page: Math.min(count, 100), ...(path ? { path } : {}),
  });
  return data.map((c) => `${c.sha.slice(0, 7)} ${c.commit.author?.date?.slice(0, 16)} ${c.commit.message.split("\n")[0]}`).join("\n") || "No commits";
}
