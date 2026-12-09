# skill-flow

**One plane to catalog, audit, and install Agent Skills into every harness.**

Self-hosted **skills catalog + MCP install plane** for the [Agent Skills](https://agentskills.io) open standard (`SKILL.md`). Search a gallery, audit packages, then materialize skills into OpenCode, Claude Code, Cursor, Codex, portable `.agents/skills`, and more.

![Hero: catalog skills, install anywhere](docs/images/campaign-hero.png)

Sibling to [mcp-flow](https://github.com/real-limitless/mcp-flow) (MCP servers) and [ansible-flow-mcp](https://github.com/real-limitless/ansible-flow-mcp) (Ansible).

[Marketing site](site/) · [PLAN.md](./PLAN.md) · [Campaign](docs/campaign/) · Apache-2.0

---

## Visual tour

| | |
| :---: | :---: |
| **Why it exists** | **Agent ritual** |
| ![Why: skill sprawl vs install plane](docs/images/campaign-why.png) | ![Ritual: search → audit → install](docs/images/campaign-ritual.png) |
| **Harness adapters** | **Operators** |
| ![Harness path matrix](docs/images/campaign-harness.png) | ![CLI, catalog, gallery](docs/images/campaign-operator.png) |

Re-shoot: `npm run campaign:capture` (from `docs/campaign/capture.sh`).

---

## Why

Skills package expertise as folders. Every harness discovers them from slightly different paths. skill-flow is the control plane:

```text
search → show → audit → install(confirm) → list_installed
```

Harnesses only see normal filesystem skills after install: no proprietary runtime lock-in.

![Without a plane vs skill-flow](docs/images/campaign-why.png)

---

## Quickstart

```bash
git clone -b DEVELOPMENT https://github.com/real-limitless/skill-flow.git
cd skill-flow
# optional: copy .env.example to .env and set SKILL_FLOW_ADMIN_TOKEN
docker compose up -d --build
docker compose exec skill-flow node -e "fetch('http://127.0.0.1:8788/health').then(r=>r.text()).then(console.log)"
npx @real-limitless/skill-flow doctor
```

The container listens on **8788** (`/health`, `/admin`, `/mcp`). Compose **exposes** that port on the project network and does not publish it on the host, so a dev stack and a prod stack can run on one machine behind Traefik. There is no fixed `container_name`. Copy [`.env.example`](./.env.example) to `.env` (Compose loads it when the file exists).

| Variable | When it matters |
| --- | --- |
| `COMPOSE_PROJECT_NAME` | Required to differ per stack when dev and prod share a Docker host. Isolates containers, networks, and the `skill-flow-home` volume. |
| `SKILL_FLOW_IMAGE` | Set a distinct tag when two stacks **build** on the same daemon. Default is `skill-flow:${COMPOSE_PROJECT_NAME:-local}`. |
| `SKILL_FLOW_PORT` | Listen port inside the container. Default `8788`. Not a host publish. |
| `SKILL_FLOW_HOST` | Bind address. Compose sets `0.0.0.0`. |
| `SKILL_FLOW_HOME` | State directory. Compose sets `/data` (the named volume). |
| `SKILL_FLOW_DB_PATH` | Operator sqlite. Default `$SKILL_FLOW_HOME/control.sqlite`. |
| `SKILL_FLOW_CATALOG_DIR` | Catalog directory. Compose sets `/app/catalog`. |
| `SKILL_FLOW_ADMIN_TOKEN` | Break-glass Bearer for `/v1` and HTTP `/mcp`, and the setup token for the first operator. When it is set, `POST /v1/auth/setup` must present it. When it is unset outside development, setup is refused. Not the browser login password. `/health` does not need it. |
| `GITHUB_TOKEN` | Optional. Raises GitHub API rate limits for remote skill fetches. |

MCP stdio is still `npx @real-limitless/skill-flow serve` (or `docker compose exec skill-flow node dist/cli.js serve`). Unscoped `npx skill-flow` is a **different** npm package.

Host Node (contributors):

Requirements: **Node.js ≥ 22.13** (`node:sqlite` needs unflagged support; Vite 7 also wants ≥22.12), `git` on PATH (for remote installs).

```bash
npm install
npm run build
npm run catalog:seed

npx @real-limitless/skill-flow doctor
npx @real-limitless/skill-flow catalog search commit
npx @real-limitless/skill-flow audit seed:hello-skill
npx @real-limitless/skill-flow install seed:hello-skill --target portable --yes
npx @real-limitless/skill-flow list
```

### MCP (stdio)

```bash
npx @real-limitless/skill-flow serve
```

OpenCode / Cursor-style config:

```json
{
  "mcpServers": {
    "skill-flow": {
      "command": "npx",
      "args": ["@real-limitless/skill-flow", "serve"]
    }
  }
}
```

Or point at a local build:

```json
{
  "mcpServers": {
    "skill-flow": {
      "command": "node",
      "args": ["/path/to/skill-flow/dist/cli.js", "serve"]
    }
  }
}
```

### HTTP `/mcp` + operator admin

`serve --http` is the control plane (not health-only): `/health`, browser `/admin`, `/v1`, Streamable HTTP `/mcp`.

```bash
npx @real-limitless/skill-flow serve --http --host 127.0.0.1 --port 8788
# first operator: http://127.0.0.1:8788/admin/  → setup, then login
# extra operators: skill-flow operator add --email other@example.com --password '********'
```

Accounts are **local to this skill-flow instance** (not shared with mcp-flow, ansible-flow, wiki-flow, or CleanFlow). After the first operator exists, signup is closed.

- Browser `/admin` uses email/password + httpOnly cookie (`sf_op`) and CSRF on mutations.
- `SKILL_FLOW_ADMIN_TOKEN` is break-glass **Bearer** for `/v1` and `/mcp`, and the setup token for the first operator. When it is set, setup must present it. When it is unset outside development, setup is refused. It is not a login password.
- HTTP `/mcp` is never unauthenticated. Stdio `serve` remains process-trust (no web login).
- Control DB: `$SKILL_FLOW_HOME/control.sqlite` (or `SKILL_FLOW_DB_PATH`). Catalog JSON and disk installs are unchanged.

### Skills over MCP (SEP-2640)

The same MCP server advertises the `io.modelcontextprotocol/skills` extension (`directoryRead: true`) plus the `resources` capability. Harnesses that speak [SEP-2640](https://modelcontextprotocol.io/seps/2640-skills-extension) call `skills/list` and `skills/get`, then read bytes with `resources/read`.

Only skills already installed on disk are served. A skill installed for a harness is `skill://<harnessId>/<scope>/<name>/SKILL.md`, for example `skill://agents/user/demo-skill/SKILL.md`. Each file is listed with a `sha256:` digest and its size in bytes. skill-flow returns those bytes and does not run skill scripts. Catalog entries that have not been installed are not part of this listing. Search, audit, and install stay on the `sf_*` tools, and install still requires `confirm: true`.

### Agent ritual (MCP tools)

| Tool | Purpose |
| --- | --- |
| `sf_search_skills` | Catalog search |
| `sf_show_skill` | Full gallery entry |
| `sf_get_skill_file` | Preview a file in a skill tree |
| `sf_audit_skill` | Static risk heuristics |
| `sf_install_skill` | Write skill tree (`confirm: true`) |
| `sf_uninstall_skill` | Remove an installed skill |
| `sf_list_installed` | Scan harness roots |
| `sf_list_harnesses` | Adapter matrix + detect |
| `sf_status` | Health |

---

## Install targets

| Target | Meaning |
| --- | --- |
| `portable` (default) | `~/.agents/skills/<name>` or project `.agents/skills` |
| `harness:opencode` | OpenCode native paths |
| `harness:claude-code` | Claude Code paths |
| `harness:cursor` | Cursor paths |
| `detected` | Every present dir-capable harness + portable |
| `generic` | `--path <parentDir>` |

Scope: `--scope user|project`.

```bash
npx @real-limitless/skill-flow install ./my-skill --target harness:opencode --scope user --yes
npx @real-limitless/skill-flow install https://github.com/org/skill-repo --yes
npx @real-limitless/skill-flow install https://github.com/org/monorepo --subpath packages/my-skill --yes
npx @real-limitless/skill-flow uninstall hello-skill --target portable
```

Git URLs must be a **skill package** (one `SKILL.md`). This product repo is not a skill; use `--subpath catalog/seed/hello-skill` if you clone it anyway. Multiple `SKILL.md` files fail until you pass `--subpath`.

---

## CLI

```bash
skill-flow serve
skill-flow serve --http
skill-flow operator add --email ops@example.com --password '********'
skill-flow operator list
skill-flow doctor
skill-flow harness list|detect
skill-flow catalog search|show|list|add|reindex
skill-flow install <source> --yes
skill-flow uninstall <name>
skill-flow list [--all]
skill-flow audit <source>
```

---

## Catalog

- Schema: `catalog/schema.json` (v1.0.0)
- Seeds: `npm run catalog:seed` → `catalog/seed/*` + `catalog/entries/*`
- Shards are gitignored; publish via factory / `catalog-data` branch (later)

Do **not** scrape competitor marketplaces as source of truth. Factory (planned) uses public git repos and seed lists only.

---

## Security

Skills are executable expertise (instructions + optional scripts). Treat install like software:

- `sf_audit_skill` before install
- Install requires explicit confirm (`--yes` / `confirm: true`)
- skill-flow never runs skill scripts during install
- High-risk patterns are flagged (curl|sh, secret paths, etc.)

---

## Marketing site

```bash
npm run catalog:seed
npm run site:build          # → site/out (default SITE_BASE=/skill-flow)
npm run site:preview        # http://127.0.0.1:4173
```

Live (after Pages enable): https://real-limitless.github.io/skill-flow/

---

## Status

**P1 install plane + seed catalog + campaign + static site + HTTP `/mcp` + `/admin` implemented.** Factory scrape is next: see [PLAN.md](./PLAN.md).

---

## License

Apache-2.0
