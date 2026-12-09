import { createHash } from "node:crypto";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  ErrorCode,
  ListResourcesRequestSchema,
  McpError,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { listInstalled } from "../harness/install.js";
import type { InstallScope } from "../types.js";
import { loadLocalSkill } from "../package/load-local.js";
import { readSkillDocument, validateSkillName } from "../package/parse-skill-md.js";

/** SEP-2640 extension key. */
export const SKILLS_EXTENSION_ID = "io.modelcontextprotocol/skills";

export const SKILL_SERVER_INSTRUCTIONS =
  "Installed Agent Skills are available through the io.modelcontextprotocol/skills extension. Call skills/list to enumerate them and resources/read to load a skill:// file. skill-flow returns file bytes only and does not run skill scripts.";

/** SEP-2640 per-skill caps. Skills at the cap are served; skills over it are not. */
export const MAX_SKILL_FILES = 512;
export const MAX_SKILL_BYTES = 16_777_216;

const SKILL_PAGE_SIZE = 50;
const RESOURCE_PAGE_SIZE = 100;
const SKILL_SCHEME = "skill://";

/** Same directories loadLocalSkill ignores, so a skipped tree cannot hide an escape. */
const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  ".venv",
  "__pycache__",
  "dist",
  ".skill-flow-test",
]);

const HARNESS_ID_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

const EXT_MIME: Record<string, string> = {
  md: "text/markdown",
  markdown: "text/markdown",
  json: "application/json",
  py: "text/x-python",
  sh: "text/x-shellscript",
  bash: "text/x-shellscript",
  js: "text/javascript",
  ts: "text/typescript",
  txt: "text/plain",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  pdf: "application/pdf",
  yml: "text/yaml",
  yaml: "text/yaml",
  html: "text/html",
  css: "text/css",
};

interface ServedFile {
  rel: string;
  uri: string;
  digest: string;
  size: number;
  mimeType: string;
}

interface ServedSkill {
  uri: string;
  key: string;
  host: string;
  segments: string[];
  root: string;
  frontmatter: Record<string, unknown>;
  files: ServedFile[];
}

const SkillsListRequestSchema = z.object({
  method: z.literal("skills/list"),
  params: z
    .object({
      cursor: z.string().optional(),
    })
    .passthrough()
    .optional(),
});

const SkillsGetRequestSchema = z.object({
  method: z.literal("skills/get"),
  params: z
    .object({
      uri: z.string(),
    })
    .passthrough(),
});

const DirectoryReadRequestSchema = z.object({
  method: z.literal("resources/directory/read"),
  params: z
    .object({
      uri: z.string(),
      cursor: z.string().optional(),
    })
    .passthrough(),
});

function invalid(message: string): never {
  throw new McpError(ErrorCode.InvalidParams, message);
}

function encodeCursor(offset: number): string {
  return Buffer.from(String(offset), "utf8").toString("base64url");
}

function decodeCursor(cursor: string): number {
  const text = Buffer.from(cursor, "base64url").toString("utf8");
  if (!/^\d+$/.test(text)) invalid("invalid cursor");
  const offset = Number(text);
  if (!Number.isSafeInteger(offset)) invalid("invalid cursor");
  return offset;
}

function paginate<T>(
  items: T[],
  cursor: string | undefined,
  pageSize: number,
): { page: T[]; nextCursor?: string } {
  const offset = cursor === undefined ? 0 : decodeCursor(cursor);
  const page = items.slice(offset, offset + pageSize);
  const next =
    offset + pageSize < items.length ? encodeCursor(offset + pageSize) : undefined;
  return { page, nextCursor: next };
}

function skillUri(host: string, segments: string[]): string {
  return `${SKILL_SCHEME}${host}/${segments.map((s) => encodeURIComponent(s)).join("/")}`;
}

/** Parse a skill:// URI without letting the URL parser collapse `..`. */
export function parseSkillUri(
  uri: string,
): { host: string; segments: string[] } | null {
  if (!uri.startsWith(SKILL_SCHEME)) return null;
  if (/[?#\\]/.test(uri)) return null;
  const rest = uri.slice(SKILL_SCHEME.length);
  const slash = rest.indexOf("/");
  if (slash <= 0) return null;
  const host = rest.slice(0, slash);
  if (!HARNESS_ID_RE.test(host)) return null;
  const path = rest.slice(slash + 1);
  if (!path || path.endsWith("/")) return null;
  const segments: string[] = [];
  for (const raw of path.split("/")) {
    if (!raw || raw === "." || raw === "..") return null;
    let decoded: string;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      return null;
    }
    if (
      !decoded ||
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("/") ||
      decoded.includes("\\")
    ) {
      return null;
    }
    segments.push(decoded);
  }
  return { host, segments };
}

function isContained(rootReal: string, targetReal: string): boolean {
  const rel = relative(rootReal, targetReal);
  if (rel === "") return true;
  if (isAbsolute(rel)) return false;
  return !rel.split(sep).includes("..");
}

function isUtf8Text(bytes: Buffer): boolean {
  if (bytes.includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

function mimeFor(rel: string, bytes: Buffer): string {
  if (rel === "SKILL.md" || rel.endsWith("/SKILL.md")) return "text/markdown";
  const dot = rel.lastIndexOf(".");
  const ext = dot >= 0 ? rel.slice(dot + 1).toLowerCase() : "";
  return EXT_MIME[ext] ?? (isUtf8Text(bytes) ? "text/plain" : "application/octet-stream");
}

function jsonFrontmatter(
  data: Record<string, unknown>,
): Record<string, unknown> | undefined {
  try {
    const encoded = JSON.stringify(data);
    if (!encoded) return undefined;
    const parsed = JSON.parse(encoded) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return undefined;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

async function findSkillDirectories(top: string): Promise<string[]> {
  const found: string[] = [];
  async function walk(dir: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (SKIP_DIRS.has(ent.name) || ent.isSymbolicLink()) continue;
      const full = join(dir, ent.name);
      if (ent.isDirectory()) await walk(full);
      else if (ent.isFile() && ent.name === "SKILL.md") found.push(dir);
    }
  }
  await walk(top);
  return found;
}

async function skillTreeEscapes(root: string): Promise<boolean> {
  let rootReal: string;
  try {
    rootReal = await realpath(root);
  } catch {
    return true;
  }
  const seen = new Set<string>();

  async function walk(dir: string): Promise<boolean> {
    let dirReal: string;
    try {
      dirReal = await realpath(dir);
    } catch {
      return true;
    }
    if (!isContained(rootReal, dirReal)) return true;
    if (seen.has(dirReal)) return false;
    seen.add(dirReal);

    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return true;
    }
    for (const ent of entries) {
      if (SKIP_DIRS.has(ent.name)) continue;
      const full = join(dir, ent.name);
      if (ent.isSymbolicLink()) {
        let target: string;
        try {
          target = await realpath(full);
        } catch {
          return true;
        }
        if (!isContained(rootReal, target)) return true;
        let linked;
        try {
          linked = await stat(full);
        } catch {
          return true;
        }
        if (linked.isDirectory() && (await walk(full))) return true;
        continue;
      }
      if (ent.isDirectory()) {
        if (await walk(full)) return true;
        continue;
      }
      if (ent.isFile()) {
        try {
          const fileReal = await realpath(full);
          if (!isContained(rootReal, fileReal)) return true;
        } catch {
          return true;
        }
      }
    }
    return false;
  }

  return walk(root);
}

async function buildSkill(input: {
  skillDir: string;
  harnessRoot: string;
  harnessId: string;
  scope: InstallScope;
}): Promise<ServedSkill | undefined> {
  const skillMdPath = join(input.skillDir, "SKILL.md");
  let raw: string;
  try {
    raw = await readFile(skillMdPath, "utf8");
  } catch {
    return undefined;
  }
  let doc;
  try {
    doc = readSkillDocument(raw);
  } catch {
    return undefined;
  }
  const frontmatter = jsonFrontmatter(doc.data);
  if (!frontmatter) return undefined;
  const name = frontmatter.name;
  const description = frontmatter.description;
  if (typeof name !== "string" || validateSkillName(name).length > 0) {
    return undefined;
  }
  if (typeof description !== "string" || description.trim() === "") {
    return undefined;
  }
  if (!HARNESS_ID_RE.test(input.harnessId)) return undefined;

  const fromRoot = relative(input.harnessRoot, input.skillDir).split(sep).join("/");
  if (
    !fromRoot ||
    fromRoot.startsWith("..") ||
    isAbsolute(fromRoot) ||
    fromRoot.split("/").includes("..")
  ) {
    return undefined;
  }
  const parts = fromRoot.split("/");
  parts[parts.length - 1] = name;
  const segments = [input.scope, ...parts];

  let pkg;
  try {
    pkg = await loadLocalSkill(input.skillDir);
  } catch {
    return undefined;
  }
  if (await skillTreeEscapes(input.skillDir)) return undefined;
  if (pkg.files.length > MAX_SKILL_FILES) return undefined;

  let rootReal: string;
  try {
    rootReal = await realpath(input.skillDir);
  } catch {
    return undefined;
  }

  const files: ServedFile[] = [];
  let total = 0;
  for (const rel of [...pkg.files].sort()) {
    if (rel.split("/").some((s) => s === "" || s === "." || s === "..")) {
      return undefined;
    }
    const full = join(input.skillDir, rel);
    let fileReal: string;
    try {
      fileReal = await realpath(full);
    } catch {
      return undefined;
    }
    if (!isContained(rootReal, fileReal)) return undefined;
    let bytes: Buffer;
    try {
      bytes = await readFile(full);
    } catch {
      return undefined;
    }
    total += bytes.length;
    if (total > MAX_SKILL_BYTES) return undefined;
    files.push({
      rel,
      uri: skillUri(input.harnessId, [...segments, ...rel.split("/")]),
      digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
      size: bytes.length,
      mimeType: mimeFor(rel, bytes),
    });
  }

  const uri = skillUri(input.harnessId, [...segments, "SKILL.md"]);
  if (!files.some((f) => f.uri === uri)) return undefined;

  return {
    uri,
    key: [input.harnessId, ...segments].join("/"),
    host: input.harnessId,
    segments,
    root: input.skillDir,
    frontmatter,
    files,
  };
}

export async function loadServedSkills(opts: {
  projectRoot?: string;
  home?: string;
} = {}): Promise<ServedSkill[]> {
  const installed = await listInstalled({
    projectRoot: opts.projectRoot,
    home: opts.home,
    scanAll: true,
  });
  const built: ServedSkill[] = [];
  for (const item of installed) {
    if (!HARNESS_ID_RE.test(item.harnessId)) continue;
    const harnessRoot = dirname(item.path);
    const dirs = await findSkillDirectories(item.path);
    for (const skillDir of dirs) {
      const skill = await buildSkill({
        skillDir,
        harnessRoot,
        harnessId: item.harnessId,
        scope: item.scope,
      });
      if (skill) built.push(skill);
    }
  }
  const counts = new Map<string, number>();
  for (const skill of built) {
    counts.set(skill.uri, (counts.get(skill.uri) ?? 0) + 1);
  }
  return built
    .filter((skill) => counts.get(skill.uri) === 1)
    .sort((a, b) => a.uri.localeCompare(b.uri));
}

type Location =
  | { kind: "file"; skill: ServedSkill; file: ServedFile }
  | { kind: "dir"; skill: ServedSkill; dirRel: string }
  | { kind: "missing" };

function locate(skills: ServedSkill[], uri: string): Location {
  const parsed = parseSkillUri(uri);
  if (!parsed) return { kind: "missing" };
  const pathKey = [parsed.host, ...parsed.segments].join("/");
  let best: ServedSkill | undefined;
  for (const skill of skills) {
    if (pathKey === skill.key || pathKey.startsWith(`${skill.key}/`)) {
      if (!best || skill.key.length > best.key.length) best = skill;
    }
  }
  if (!best) return { kind: "missing" };
  const rel = pathKey === best.key ? "" : pathKey.slice(best.key.length + 1);
  if (rel === "") return { kind: "dir", skill: best, dirRel: "" };
  const file = best.files.find((item) => item.rel === rel);
  if (file) return { kind: "file", skill: best, file };
  const prefix = `${rel}/`;
  if (best.files.some((item) => item.rel.startsWith(prefix))) {
    return { kind: "dir", skill: best, dirRel: rel };
  }
  return { kind: "missing" };
}

function skillEntry(skill: ServedSkill) {
  return {
    uri: skill.uri,
    frontmatter: skill.frontmatter,
    resources: skill.files.map((file) => ({
      uri: file.uri,
      digest: file.digest,
      size: file.size,
    })),
  };
}

function fileResources(skills: ServedSkill[]) {
  const entryByUri = new Map(skills.map((skill) => [skill.uri, skill]));
  const byUri = new Map<
    string,
    { uri: string; name: string; mimeType: string; size: number; description?: string }
  >();
  for (const skill of skills) {
    for (const file of skill.files) {
      if (byUri.has(file.uri)) continue;
      const owner = entryByUri.get(file.uri);
      const description = owner?.frontmatter.description;
      byUri.set(file.uri, {
        uri: file.uri,
        name: owner ? String(owner.frontmatter.name) : file.rel.slice(file.rel.lastIndexOf("/") + 1),
        mimeType: file.mimeType,
        size: file.size,
        ...(typeof description === "string" ? { description } : {}),
      });
    }
  }
  return [...byUri.values()].sort((a, b) => a.uri.localeCompare(b.uri));
}

function directoryChildren(skill: ServedSkill, dirRel: string, skills: ServedSkill[]) {
  const entryByUri = new Map(skills.map((item) => [item.uri, item]));
  const prefix = dirRel ? `${dirRel}/` : "";
  const children = new Map<
    string,
    { uri: string; name: string; mimeType: string; size?: number; description?: string }
  >();
  for (const file of skill.files) {
    if (prefix && !file.rel.startsWith(prefix)) continue;
    const rest = prefix ? file.rel.slice(prefix.length) : file.rel;
    if (!rest) continue;
    const slash = rest.indexOf("/");
    if (slash === -1) {
      if (children.get(rest)?.mimeType === "inode/directory") continue;
      const owner = entryByUri.get(file.uri);
      const description = owner?.frontmatter.description;
      children.set(rest, {
        uri: file.uri,
        name: owner
          ? String(owner.frontmatter.name)
          : rest,
        mimeType: file.mimeType,
        size: file.size,
        ...(typeof description === "string" ? { description } : {}),
      });
      continue;
    }
    const name = rest.slice(0, slash);
    const existing = children.get(name);
    if (existing?.mimeType === "inode/directory") continue;
    const dirParts = dirRel ? [...dirRel.split("/"), name] : [name];
    children.set(name, {
      uri: skillUri(skill.host, [...skill.segments, ...dirParts]),
      name,
      mimeType: "inode/directory",
    });
  }
  return [...children.values()].sort(
    (a, b) => a.name.localeCompare(b.name) || a.uri.localeCompare(b.uri),
  );
}

async function readServedFile(
  file: ServedFile,
  skill: ServedSkill,
): Promise<{ mimeType: string; text?: string; blob?: string }> {
  const full = join(skill.root, file.rel);
  let bytes: Buffer;
  try {
    const rootReal = await realpath(skill.root);
    const fileReal = await realpath(full);
    if (!isContained(rootReal, fileReal)) invalid("unknown skill resource");
    bytes = await readFile(fileReal);
  } catch (err) {
    if (err instanceof McpError) throw err;
    invalid("unknown skill resource");
  }
  const mimeType = mimeFor(file.rel, bytes);
  if (isUtf8Text(bytes)) {
    return { mimeType, text: bytes.toString("utf8") };
  }
  return { mimeType, blob: bytes.toString("base64") };
}

export function registerInstalledSkills(
  server: Server,
  opts: { projectRoot?: string; home?: string } = {},
): void {
  const load = () =>
    loadServedSkills({ projectRoot: opts.projectRoot, home: opts.home });

  server.setRequestHandler(SkillsListRequestSchema, async (request) => {
    const skills = await load();
    const { page, nextCursor } = paginate(
      skills,
      request.params?.cursor,
      SKILL_PAGE_SIZE,
    );
    return {
      resultType: "complete",
      skills: page.map(skillEntry),
      ...(nextCursor ? { nextCursor } : {}),
    } as never;
  });

  server.setRequestHandler(SkillsGetRequestSchema, async (request) => {
    const skills = await load();
    const skill = skills.find((item) => item.uri === request.params.uri);
    if (!skill) invalid("unknown skill");
    return {
      resultType: "complete",
      skill: skillEntry(skill),
    } as never;
  });

  server.setRequestHandler(ListResourcesRequestSchema, async (request) => {
    const skills = await load();
    const { page, nextCursor } = paginate(
      fileResources(skills),
      request.params?.cursor,
      RESOURCE_PAGE_SIZE,
    );
    return {
      resources: page,
      ...(nextCursor ? { nextCursor } : {}),
    };
  });

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const skills = await load();
    const location = locate(skills, request.params.uri);
    if (location.kind !== "file") invalid("unknown skill resource");
    const body = await readServedFile(location.file, location.skill);
    return {
      contents: [
        {
          uri: location.file.uri,
          mimeType: body.mimeType,
          ...(body.text !== undefined ? { text: body.text } : { blob: body.blob }),
        },
      ],
    };
  });

  server.setRequestHandler(DirectoryReadRequestSchema, async (request) => {
    const skills = await load();
    const location = locate(skills, request.params.uri);
    if (location.kind !== "dir") invalid("unknown skill directory");
    const children = directoryChildren(location.skill, location.dirRel, skills);
    const { page, nextCursor } = paginate(
      children,
      request.params.cursor,
      RESOURCE_PAGE_SIZE,
    );
    return {
      resultType: "complete",
      resources: page,
      ...(nextCursor ? { nextCursor } : {}),
    } as never;
  });
}
