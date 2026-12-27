// Run in the checkout. PAGES_BASE_URL comes from configure-pages' base_url.
// Only a successful run with a content output is eligible for build and deploy.
import { execFileSync } from "node:child_process"
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { pathToFileURL } from "node:url"
import { dirname, join } from "node:path"

const git = (...args) => execFileSync("git", args, { maxBuffer: 32 * 1024 * 1024 })
const text = value => typeof value === "string" && value.trim() !== ""

// #3933 R-I, on the public usageTermsProjection (including its display words).
function chartered(repository) {
  const terms = repository?.usage_terms?.terms
  if (!text(repository?.charter_ratified_at) || !Array.isArray(terms) || terms.length !== 7) return false
  const { crawl, conditions, attribution, training, contact, date, version } =
    Object.fromEntries(terms.map(t => [t?.term, t?.value]))
  return ["Allowed", "Not allowed", "Allowed with conditions"].includes(crawl)
    && (crawl === "Allowed with conditions" ? text(conditions) : conditions === "")
    && text(attribution) && text(contact) && ["Allowed", "Not allowed"].includes(training)
    && text(date) && /^\d{4}-\d\d-\d\d$/.test(date) && Number.isFinite(Date.parse(date))
    && new Date(date).toISOString().startsWith(date)
    && text(version) && /^[1-9]\d*$/.test(version)
}

// The writer emits block mappings and sequences. Parse that subset here,
// before Quartz or its dependencies are installed.
export function frontmatter(source) {
  const lines = source.split(/\r?\n/)
  if (!/^---\s*$/.test(lines[0])) return
  const end = lines.findIndex((line, i) => i > 0 && /^---\s*$/.test(line))
  if (end < 0) throw Error("unterminated frontmatter")
  const stack = []
  let nested = true
  let blockIndent = -1
  let plain = false
  for (let i = 1; i < end; i++) {
    const line = lines[i]
    if (!line.trim() || line.trimStart().startsWith("#")) continue
    const indent = line.length - line.trimStart().length
    if (indent > blockIndent && blockIndent >= 0) continue
    blockIndent = -1
    if (/^ *\t/.test(line)) throw Error("tab indentation")
    // stringifyYaml wraps long plain descriptions onto indented lines.
    if (plain && indent > stack.at(-1).indent && !/:(?:\s|$)|^-(?: |$)/.test(line.trim())) continue
    plain = false
    const item = /^-(?: |$)/.test(line.trim())
    const dedent = stack.length && indent < stack.at(-1).indent
    while (stack.length && indent < stack.at(-1).indent) stack.pop()
    if (dedent && indent !== stack.at(-1)?.indent) throw Error("invalid dedent")
    if (!stack.length || indent > stack.at(-1).indent) {
      if (!nested || (!stack.length && (item || indent))) throw Error("invalid indentation")
      stack.push({ indent, item, keys: new Set() })
    }
    if (stack.at(-1).item !== item) throw Error("mixed collection")
    let value = line.trim()
    if (item) value = value.slice(1).trim()
    const field = /^([\w.-]+):(?:\s+|$)/.exec(value)
    if (field) {
      if (item) stack.push({ indent: indent + 2, item: false, keys: new Set() })
      const keys = stack.at(-1).keys
      if (keys.has(field[1])) throw Error("duplicate field")
      keys.add(field[1])
      value = value.slice(field[0].length)
    } else if (!item) throw Error("expected a mapping")
    // The writer folds long quoted scalars too. Escaped double quotes and
    // doubled apostrophes belong to the value, not the closing delimiter.
    if (value.startsWith('"') || value.startsWith("'")) {
      const open = value[0] === '"' ? /^(?:[^"\\]|\\.)*$/ : /^(?:[^']|'')*$/
      let part = value.slice(1)
      while (open.test(part)) {
        if (++i >= end || lines[i].trim() && !lines[i].startsWith(" ".repeat(stack.at(-1).indent + 1)))
          throw Error("unterminated quoted string")
        part = lines[i].trim()
        value += " " + part
      }
    }
    nested = !value
    if (/^[|>]2?[-+]?$/.test(value)) blockIndent = stack.at(-1).indent
    // Existing claims also use YAML flow lists of plain category names.
    else if (/^\[\s*[\p{L}\p{N}_./ -]+(?:,\s*[\p{L}\p{N}_./ -]+)*\]$/u.test(value)) continue
    else if (/^["[{]/.test(value)) JSON.parse(value)
    else if (value.startsWith("'")) {
      if (!/^'(?:[^']|'')*'$/.test(value)) throw Error("invalid quoted string")
    } else if (/:(?:\s|$)|^[\]},@%!&*]/.test(value)) throw Error("invalid scalar")
    else plain = !!value
  }
}

function stage() {
  const { GITHUB_SHA: sha, PAGES_BASE_URL: base, GITHUB_OUTPUT, RUNNER_TEMP } = process.env
  const head = git("rev-parse", "HEAD").toString().trim()
  // origin/HEAD in a detached checkout can be stale. Ask the remote directly.
  if (sha !== head || git("ls-remote", "--exit-code", "origin", "HEAD").toString().split("\t")[0] !== head)
    throw Error("not the default branch tip")

  // Read regular blobs by object ID so neither symlinks nor workspace files
  // can substitute different bytes for what the commit lists.
  const tree = new Map()
  for (const record of git("ls-tree", "-rz", head).toString().split("\0")) {
    if (!record) continue
    const tab = record.indexOf("\t")
    const [mode, , oid] = record.slice(0, tab).split(" ")
    tree.set(record.slice(tab + 1), mode.startsWith("100") ? oid : null)
  }
  function read(path) {
    const oid = tree.get(path)
    if (!oid) throw Error("missing or not a regular file: " + path)
    return git("cat-file", "blob", oid)
  }

  if (!tree.has("index.json")) return
  let bytes, index
  try {
    bytes = read("index.json")
    index = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(bytes))
  } catch (error) {
    throw Error("index.json: " + error.message)
  }
  if (!tree.get("CHARTER.md") || !chartered(index?.repository)) return
  const pages = new Map()
  function add(path, target = path) {
    if (typeof path !== "string" || !path.endsWith(".md") || path.includes("\\")
      || path.split("/").some(part => !part || part.startsWith("."))
      || /^(keys|site)\//i.test(path) || pages.has(target))
      throw Error("invalid or duplicate index.json path: " + path)
    pages.set(target, path)
  }
  add("README.md", "index.md")
  for (const path of ["CHARTER.md", "POLICY.md", "AGENTS.md", "EXCHANGE.md"]) add(path)
  for (const claim of index.artifacts) {
    add(claim.path)
    for (const version of claim.versions ?? []) add(version.version_path)
  }
  for (const idea of index.ideas ?? []) {
    add(idea.path, idea.path.startsWith("ideas/") ? idea.path : "ideas/" + idea.path)
  }

  if (!base || new URL(base).protocol !== "https:" || /[\r\n]/.test(base)) throw Error("invalid Pages base_url")
  const content = mkdtempSync(join(RUNNER_TEMP, "content-"))
  const { parse } = createRequire(import.meta.url)("yaml")
  const sources = new Map()
  for (const [target, path] of pages) {
    try {
      const source = new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(read(path))
      frontmatter(source)
      const match = /^--- *\r?\n([\s\S]*?)^--- *\r?$/m.exec(source)
      sources.set(path, { source, body: match?.index === 0 ? source.slice(match[0].length).trimStart() : source,
        fields: match?.index === 0 ? parse(match[1]) : {} })
    } catch (error) {
      throw Error(path + ": " + error.message)
    }
  }
  const rendered = render(index, sources)
  for (const [target, path] of pages) {
    const file = join(content, target)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, rendered.get(path) ?? sources.get(path).source)
  }
  writeFileSync(join(content, "index.json"), bytes)
  const blocked = index.repository.usage_terms.terms.some(t => t.term === "crawl" && t.value === "Not allowed")
  appendFileSync(GITHUB_OUTPUT, "content=" + content + "\nbase_url=" + base + "\nnoindex=" + blocked + "\n")
}

// Generate only public fields. Quartz also indexes frontmatter and every file in content.
// Quartz adds the repository's folder to a link itself, so links start at the content root.
function render({ repository, artifacts, ideas = [] }, sources) {
  const output = new Map()
  const link = (title, path) => "[" + title.replaceAll("]", "\\]") + "](/" +
    // Quartz decodes the rest and turns it into the page's address by its own rule, which drops ? and #.
    encodeURI(path.replace(/[?#]/g, "")).replaceAll("(", "%28").replaceAll(")", "%29") + ")"
  const terms = list => list.map(t => "- " + t.name + " · " + t.value).join("\n")
  const current = repository.usage_terms.terms
  const charter = current.find(t => t.term === "version").value
  const team = repository.organization
  const claims = [], records = []
  const titles = new Set()
  for (const claim of artifacts) {
    if (titles.has(claim.title)) throw Error(claim.path + ": duplicate title")
    titles.add(claim.title)
    const versions = claim.versions
    if (!versions?.some(v => v.version_path === claim.version_path)) throw Error(claim.path + ": missing current version")
    const history = versions.map(v => link("Version " + v.version, v.version_path) +
      (v.version_path === claim.version_path ? " · current" : "")).join("\n\n")
    for (const v of versions) {
      const path = v.version_path
      const block = /^```json\r?\n([\s\S]*?)\r?\n```\s*$/.exec(sources.get(path).body)
      let record
      try { record = JSON.parse(block?.[1]) } catch { throw Error(path + ": missing usage snapshot or version record") }
      const { use, state, date, disagreement, text: body } = record
      if (!use?.legacy && (use?.terms?.length !== 7 || !use.charterVersion || !use.termsVersion))
        throw Error(path + ": missing usage snapshot")
      const mark = state === "Set aside" ? "Set aside · " + date + "\n\n" + team + " no longer stands behind this claim." : ""
      const header = [mark, state + " · " + date, disagreement, "How others may use it",
        use.legacy || ("Charter " + use.charterVersion + " · Terms " + use.termsVersion + "\n\n" + terms(use.terms))]
        .filter(Boolean).join("\n\n")
      const page = (title, text) => "---\ntitle: " + JSON.stringify(title) + "\n---\n\n" +
        header + "\n\n" + text + "\n\n" + history + "\n"
      output.set(path, page(claim.title + " · Version " + v.version, body))
      if (path === claim.version_path) {
        output.set(claim.path, page(claim.title, sources.get(claim.path).body))
        claims.push({ id: claim.id, title: claim.title, date, line: link(claim.title, claim.path) + " · " + state + " · " + date })
      }
    }
  }
  for (const idea of ideas) {
    const { body, fields } = sources.get(idea.path)
    const title = fields.title ?? body.split("\n")[0]
    const date = idea.revoked ?? idea.recorded_at
    const label = (idea.revoked ? "Revoked" : "Recorded") + " · " + date
    const path = idea.path.startsWith("ideas/") ? idea.path : "ideas/" + idea.path
    records.push({ id: idea.fingerprint, title, date, line: link(title, path) + " · " + label })
    output.set(idea.path, label + "\n\n" + body)
  }
  const list = (heading, rows) => ["## " + heading, ...rows.sort((a, b) =>
    Date.parse(b.date) - Date.parse(a.date) || a.title.toLowerCase().localeCompare(b.title.toLowerCase(), "en") ||
    a.id.localeCompare(b.id, "en")).map(r => "- " + r.line)].join("\n")
  output.set("README.md", ["---\ntitle: " + JSON.stringify(team) + "\n---", link("Charter · Version " + charter, "CHARTER.md") +
    " · Ratified " + repository.charter_ratified_at, terms(current), list("Claims", claims),
    list("Recorded ideas", records), link("How we publish", "POLICY.md"), link("Notes for agents", "AGENTS.md"),
    link("Exchange", "EXCHANGE.md")].join("\n\n") + "\n")
  return output
}

function configure() {
  const { parse, stringify } = createRequire(import.meta.url)("yaml")
  const config = parse(readFileSync("quartz.config.default.yaml", "utf8"))
  const settings = parse(readFileSync(new URL("quartz.config.yaml", import.meta.url), "utf8"))
  const site = config.configuration ?? config
  site.baseUrl = process.env.PAGES_BASE_URL.replace(/^https:\/\//, "").replace(/\/$/, "")
  site.pageTitle = JSON.parse(readFileSync("../index.json", "utf8")).repository.organization
  site.analytics = settings.analytics
  Object.assign(site.theme, settings.theme)
  for (const [name, { enabled, options }] of Object.entries(settings.plugins)) {
    const entry = config.plugins.find(p => p.source.split("/").at(-1) === name)
    if (!entry) throw Error("Quartz no longer lists the plugin " + name)
    entry.enabled = enabled
    if (options) entry.options = { ...entry.options, ...options }
  }
  writeFileSync("quartz.config.yaml", stringify(config))
}

function finish() {
  if (process.env.NOINDEX !== "true") return
  for (const path of readdirSync("public", { recursive: true })) {
    if (!path.endsWith(".html")) continue
    const file = join("public", path)
    const html = readFileSync(file, "utf8")
    writeFileSync(file, html.replace(/<\/head>/i, '<meta name="robots" content="noindex"></head>'))
  }
}

// The publisher imports the same dependency-free check without running the CLI.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv[2] === "configure") configure()
    else if (process.argv[2] === "finish") finish()
    else stage()
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
