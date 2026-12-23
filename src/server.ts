import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { getFile, listDir, searchFiles } from "./github.js";
import { searchCode } from "./code-search.js";
import { brainRead, brainList, brainSearch, brainWrite, brainAppend, brainHistory } from "./brain.js";

export function createServer(): McpServer {
  const server = new McpServer({
    name: "bright-engine-github",
    version: "1.0.0",
  });

  server.tool(
    "getFile",
    "Read a file from the bright_engine GitHub repository. Returns the full file content as text.",
    { path: z.string().describe("File path relative to repo root (e.g. 'src/index.ts' or 'prisma/schema.prisma')") },
    async ({ path }) => {
      try {
        const content = await getFile(path);
        return { content: [{ type: "text" as const, text: content }] };
      } catch (err: any) {
        return { content: [{ type: "text" as const, text: `Error: ${err.message}` }], isError: true };
      }
    }
  );

  server.tool(
    "listDir",
    "List files and directories at a given path in the bright_engine GitHub repository.",
    { path: z.string().default("").describe("Directory path relative to repo root. Empty string for root.") },
    async ({ path }) => {
      try {
        const entries = await listDir(path);
        const formatted = entries
          .map((e) => `${e.type === "dir" ? "📁" : "📄"} ${e.name}${e.type === "file" ? ` (${e.size}B)` : ""}`)
          .join("\n");
        return { content: [{ type: "text" as const, text: formatted || "Empty directory" }] };
      } catch (err: any) {
        return { content: [{ type: "text" as const, text: `Error: ${err.message}` }], isError: true };
      }
    }
  );

  server.tool(
    "searchFiles",
    "Search for files by name pattern in the bright_engine GitHub repository. Returns up to 100 matching file paths.",
    { pattern: z.string().describe("Filename pattern to search for (case-insensitive, e.g. 'schema' or 'route.ts')") },
    async ({ pattern }) => {
      try {
        const paths = await searchFiles(pattern);
        const text = paths.length > 0
          ? `Found ${paths.length} file(s):\n${paths.join("\n")}`
          : `No files found matching "${pattern}"`;
        return { content: [{ type: "text" as const, text }] };
      } catch (err: any) {
        return { content: [{ type: "text" as const, text: `Error: ${err.message}` }], isError: true };
      }
    }
  );

  server.tool(
    "searchCode",
    "Full-text search across the bright_engine repo contents (file contents, not just filenames). Uses ripgrep on a locally cloned copy of the repo, refreshed every 30 seconds. Supports literal (default), case-insensitive, regex, and glob-filtered searches. Prefer this over calling getFile repeatedly when looking for where a symbol/string appears in the codebase.",
    {
      query: z.string().describe("The string to search for. Literal substring by default (special chars are not interpreted). Treated as a regex only when regex: true."),
      file_pattern: z.string().optional().describe("Glob to restrict which files are searched (e.g. '*.ts', 'src/app/api/**/*.ts', 'prisma/schema.prisma'). Omit to search the whole repo, excluding lock files and minified assets."),
      case_insensitive: z.boolean().optional().default(false).describe("Case-insensitive match. Default false."),
      regex: z.boolean().optional().default(false).describe("Treat query as a regex (ripgrep default syntax). Default false."),
      limit: z.number().int().positive().optional().default(50).describe("Max results to return. Default 50, hard cap 200. When exceeded, truncated: true in the response."),
    },
    async ({ query, file_pattern, case_insensitive, regex, limit }) => {
      try {
        const result = await searchCode({ query, file_pattern, case_insensitive, regex, limit });
        if ("error" in result) {
          return { content: [{ type: "text" as const, text: `Error: ${result.error}` }], isError: true };
        }
        return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
      } catch (err: any) {
        return { content: [{ type: "text" as const, text: `Error: ${err.message}` }], isError: true };
      }
    }
  );

  // ---- Brain tools (2026-12-19): shared read/write brain for claude.ai + Claude Code ----
  const ok = (text: string) => ({ content: [{ type: "text" as const, text }] });
  const fail = (err: any) => ({ content: [{ type: "text" as const, text: `Error: ${err.message}` }], isError: true });

  server.tool(
    "brainRead",
    "Read a file (or list a folder) in Andrew's shared brain repo (ba-brain). Start every session by reading BRAIN.md.",
    { path: z.string().describe("Path in the brain repo, e.g. 'BRAIN.md', 'tried/', 'data/traps/ba-leads.md'") },
    async ({ path }) => { try { return ok(await brainRead(path)); } catch (e) { return fail(e); } }
  );

  server.tool(
    "brainList",
    "List every file in the brain repo (recursively), optionally under a folder.",
    { prefix: z.string().optional().default("").describe("Folder to list, e.g. 'tried'. Empty for everything.") },
    async ({ prefix }) => { try { return ok(await brainList(prefix)); } catch (e) { return fail(e); } }
  );

  server.tool(
    "brainSearch",
    "Search the brain repo for lines containing ALL the given words (case-insensitive). Use before any suggestion (search tried/ and decisions/) and before any number (data/). Skips raw/ unless include_raw is true.",
    {
      query: z.string().describe("Words to find, e.g. 'price first' or 'telnyx'"),
      prefix: z.string().optional().default("").describe("Limit to a folder, e.g. 'tried'"),
      include_raw: z.boolean().optional().default(false).describe("Also search raw/ (old chats and docs). Slower."),
      limit: z.number().int().positive().optional().default(60),
    },
    async ({ query, prefix, include_raw, limit }) => { try { return ok(await brainSearch(query, prefix, include_raw, Math.min(limit, 200))); } catch (e) { return fail(e); } }
  );

  server.tool(
    "brainWrite",
    "Create or replace a file in the brain repo. Every write is a git commit (undoable). Refuses raw/, non-text files, and anything that looks like a secret (keys, card numbers). Prefer brainAppend for logs.",
    {
      path: z.string().describe("Path, e.g. 'tried/2026-12-20_price-first.md'"),
      content: z.string().describe("Full new file content"),
      message: z.string().describe("Commit message: what changed and why"),
    },
    async ({ path, content, message }) => { try { return ok(await brainWrite(path, content, message)); } catch (e) { return fail(e); } }
  );

  server.tool(
    "brainAppend",
    "Append lines to the end of a brain file (creates it if missing). Use for decisions/log.md, errors.md, inbox.md, history/timeline.md, and new traps in data/traps/<system>.md (the file data/traps.md names for that table). Never append to data/traps.md itself: it is a short index with a 3,000 B cap.",
    {
      path: z.string(),
      text: z.string().describe("Lines to add"),
      message: z.string().describe("Commit message"),
    },
    async ({ path, text, message }) => { try { return ok(await brainAppend(path, text, message)); } catch (e) { return fail(e); } }
  );

  server.tool(
    "brainHistory",
    "Recent commits to the brain (optionally for one file). Use to see what changed or to find a version to restore.",
    { path: z.string().optional().default(""), count: z.number().int().positive().optional().default(20) },
    async ({ path, count }) => { try { return ok(await brainHistory(path, count)); } catch (e) { return fail(e); } }
  );

  return server;
}