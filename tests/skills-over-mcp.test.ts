import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { createSkillFlowServer } from "../src/mcp/server.js";

const temps: string[] = [];
const clients: Client[] = [];

afterEach(async () => {
  while (clients.length) {
    await clients.pop()!.close();
  }
  for (const dir of temps.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

const PassThrough = z.object({}).passthrough();

interface SkillResource {
  uri: string;
  digest: string;
  size: number;
}

interface SkillEntry {
  uri: string;
  frontmatter: Record<string, unknown>;
  resources: SkillResource[];
}

interface SkillListResult {
  resultType: string;
  skills: SkillEntry[];
  nextCursor?: string;
}

interface DirectoryResult {
  resultType: string;
  resources: Array<{ uri: string; name: string; mimeType: string }>;
  nextCursor?: string;
}

async function writeSkill(dir: string, markdown: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "SKILL.md"), markdown);
}

async function connectIsolated(home: string, projectRoot: string): Promise<Client> {
  const server = createSkillFlowServer({
    catalogDir: join(projectRoot, "catalog"),
    projectRoot,
    home,
  });
  const client = new Client({ name: "skill-flow-test", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([
    client.connect(clientTransport),
    server.connect(serverTransport),
  ]);
  clients.push(client);
  return client;
}

async function listAllSkills(client: Client): Promise<SkillEntry[]> {
  const skills: SkillEntry[] = [];
  let cursor: string | undefined;
  do {
    const result = (await client.request(
      { method: "skills/list", params: cursor ? { cursor } : {} },
      PassThrough,
    )) as SkillListResult;
    expect(result.resultType).toBe("complete");
    skills.push(...result.skills);
    cursor = result.nextCursor;
  } while (cursor);
  return skills;
}

describe("skills over MCP", () => {
  it("serves installed skills and omits unsafe ones", async () => {
    const root = await mkdtemp(join(tmpdir(), "sf-sep-"));
    temps.push(root);
    const home = join(root, "home");
    const project = join(root, "project");
    const userSkills = join(home, ".agents", "skills");

    await writeSkill(
      join(userSkills, "demo-skill"),
      `---
name: demo-skill
description: Use the demo skill when tests ask for it.
license: Apache-2.0
allowed-tools: Read
author: skill-flow-test
metadata:
  version: "2.1.0"
---

# Demo
Follow the guide.
`,
    );
    await mkdir(join(userSkills, "demo-skill", "references", "mini"), {
      recursive: true,
    });
    await writeFile(
      join(userSkills, "demo-skill", "references", "GUIDE.md"),
      "guide body\n",
    );
    await writeFile(
      join(userSkills, "demo-skill", "references", "mini", "SKILL.md"),
      `---
name: mini
description: Nested skill used only by the demo skill.
---

# Mini
`,
    );
    await writeFile(
      join(userSkills, "demo-skill", "references", "mini", "notes.md"),
      "nested note\n",
    );
    await writeFile(
      join(userSkills, "demo-skill", "references", "blob.bin"),
      Buffer.from([0, 255, 254, 1]),
    );

    await writeSkill(
      join(userSkills, "other-dir"),
      `---
name: renamed-skill
description: Directory name and frontmatter name differ.
---

# Renamed
`,
    );
    await writeSkill(
      join(project, ".agents", "skills", "proj-skill"),
      `---
name: proj-skill
description: Project-scoped installed skill.
---

# Project
`,
    );
    await writeSkill(
      join(userSkills, "BadName"),
      `---
name: BadName
description: Name is not agentskills kebab-case.
---

# Bad
`,
    );
    const leakDir = join(userSkills, "leak-skill");
    await writeSkill(
      leakDir,
      `---
name: leak-skill
description: Contains a symlink that leaves the skill root.
---

# Leak
`,
    );
    await writeFile(join(home, "outside.txt"), "secret\n");
    await symlink(join(home, "outside.txt"), join(leakDir, "leak.txt"));

    const wideDir = join(userSkills, "wide-skill");
    await writeSkill(
      wideDir,
      `---
name: wide-skill
description: More files than SEP-2640 allows.
---

# Wide
`,
    );
    await Promise.all(
      Array.from({ length: 512 }, (_, i) =>
        writeFile(join(wideDir, `f-${i}.txt`), "x"),
      ),
    );

    for (let i = 0; i < 51; i += 1) {
      const name = `page-${String(i).padStart(2, "0")}`;
      await writeSkill(
        join(userSkills, name),
        `---
name: ${name}
description: Pagination fixture ${name}.
---

# ${name}
`,
      );
    }

    const client = await connectIsolated(home, project);
    const caps = client.getServerCapabilities();
    expect(caps?.resources).toBeDefined();
    expect(caps?.extensions?.["io.modelcontextprotocol/skills"]).toEqual({
      directoryRead: true,
    });
    expect(client.getInstructions()).toContain("skills/list");

    const tools = await client.listTools();
    expect(tools.tools.map((tool) => tool.name)).toContain("sf_search_skills");

    const first = (await client.request(
      { method: "skills/list", params: {} },
      PassThrough,
    )) as SkillListResult;
    expect(first.resultType).toBe("complete");
    expect(first.skills).toHaveLength(50);
    expect(first.nextCursor).toBeTypeOf("string");

    const skills = await listAllSkills(client);
    const byUri = new Map(skills.map((skill) => [skill.uri, skill]));
    expect(byUri.size).toBe(skills.length);

    const demoUri = "skill://agents/user/demo-skill/SKILL.md";
    const miniUri = "skill://agents/user/demo-skill/references/mini/SKILL.md";
    const demo = byUri.get(demoUri);
    const mini = byUri.get(miniUri);
    expect(demo).toBeDefined();
    expect(mini).toBeDefined();
    expect(demo?.frontmatter).toMatchObject({
      name: "demo-skill",
      description: "Use the demo skill when tests ask for it.",
      license: "Apache-2.0",
      "allowed-tools": "Read",
      author: "skill-flow-test",
      metadata: { version: "2.1.0" },
    });
    expect(demo?.frontmatter).not.toHaveProperty("extra");
    expect(demo?.frontmatter).not.toHaveProperty("allowedTools");

    const guideUri = "skill://agents/user/demo-skill/references/GUIDE.md";
    const guideBytes = await readFile(
      join(userSkills, "demo-skill", "references", "GUIDE.md"),
    );
    const guide = demo?.resources.find((item) => item.uri === guideUri);
    expect(guide).toMatchObject({
      digest: `sha256:${createHash("sha256").update(guideBytes).digest("hex")}`,
      size: guideBytes.length,
    });
    expect(demo?.resources.map((item) => item.uri)).toContain(miniUri);
    expect(mini?.resources.map((item) => item.uri).sort()).toEqual([
      miniUri,
      "skill://agents/user/demo-skill/references/mini/notes.md",
    ]);

    const readGuide = await client.readResource({ uri: guideUri });
    expect(readGuide.contents[0]).toMatchObject({
      uri: guideUri,
      mimeType: "text/markdown",
      text: guideBytes.toString("utf8"),
    });

    const blobUri = "skill://agents/user/demo-skill/references/blob.bin";
    const readBlob = await client.readResource({ uri: blobUri });
    expect(readBlob.contents[0]).toMatchObject({
      uri: blobUri,
      blob: Buffer.from([0, 255, 254, 1]).toString("base64"),
    });
    expect(readBlob.contents[0]).not.toHaveProperty("text");

    const got = (await client.request(
      { method: "skills/get", params: { uri: miniUri } },
      PassThrough,
    )) as { resultType: string; skill: SkillEntry };
    expect(got.resultType).toBe("complete");
    expect(got.skill.uri).toBe(miniUri);
    expect(got.skill.frontmatter.name).toBe("mini");

    expect(byUri.has("skill://agents/user/renamed-skill/SKILL.md")).toBe(true);
    expect(byUri.has("skill://agents/project/proj-skill/SKILL.md")).toBe(true);
    expect(byUri.has("skill://agents/user/wide-skill/SKILL.md")).toBe(false);
    expect(byUri.has("skill://agents/user/BadName/SKILL.md")).toBe(false);
    expect(byUri.has("skill://agents/user/leak-skill/SKILL.md")).toBe(false);

    const top = (await client.request(
      {
        method: "resources/directory/read",
        params: { uri: "skill://agents/user/demo-skill" },
      },
      PassThrough,
    )) as DirectoryResult;
    expect(top.resultType).toBe("complete");
    expect(top.resources.map((item) => item.uri).sort()).toEqual([
      demoUri,
      "skill://agents/user/demo-skill/references",
    ]);
    expect(
      top.resources.find((item) => item.uri.endsWith("/references"))?.mimeType,
    ).toBe("inode/directory");

    const references = (await client.request(
      {
        method: "resources/directory/read",
        params: { uri: "skill://agents/user/demo-skill/references" },
      },
      PassThrough,
    )) as DirectoryResult;
    const referenceUris = references.resources.map((item) => item.uri);
    expect(referenceUris).toContain(guideUri);
    expect(referenceUris).toContain(
      "skill://agents/user/demo-skill/references/mini",
    );
    expect(referenceUris).not.toContain(
      "skill://agents/user/demo-skill/references/mini/notes.md",
    );
    expect(
      references.resources.find((item) => item.uri.endsWith("/mini"))?.mimeType,
    ).toBe("inode/directory");

    await expect(
      client.request(
        { method: "skills/get", params: { uri: "skill://agents/user/nope/SKILL.md" } },
        PassThrough,
      ),
    ).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
    await expect(
      client.readResource({
        uri: "skill://agents/user/demo-skill/../demo-skill/SKILL.md",
      }),
    ).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
    await expect(
      client.request(
        { method: "resources/directory/read", params: { uri: demoUri } },
        PassThrough,
      ),
    ).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
    await expect(
      client.request(
        { method: "skills/list", params: { cursor: "not-a-cursor" } },
        PassThrough,
      ),
    ).rejects.toMatchObject({ code: ErrorCode.InvalidParams });

    const listed = await client.listResources();
    expect(listed.resources.map((item) => item.uri)).toContain(demoUri);
    expect(
      listed.resources.find((item) => item.uri === demoUri),
    ).toMatchObject({
      name: "demo-skill",
      mimeType: "text/markdown",
    });
  });
});
