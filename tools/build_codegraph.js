#!/usr/bin/env node

const fs = require("node:fs");
const path = require("node:path");

const ROOT = process.cwd();
const STABLE_GENERATED_AT = "1970-01-01T00:00:00.000Z";
const OUTPUT_DIR = "codegraph";
const GRAPH_PATH = "codegraph/project-graph.json";
const SUMMARY_PATH = "codegraph/project-graph.summary.md";
const VALIDATION_PATH = "codegraph/project-graph.validation.json";

const EXCLUDED_SEGMENTS = new Set([
  "node_modules",
  ".git",
  ".agent-runtime",
  ".agent-dag",
  "build",
  "dist",
  "codegraph",
  "__pycache__",
]);

const SCAN_RULES = [
  { exact: "package.json" },
  { prefix: "tools/", suffixes: [".js"] },
  { exact: ".opencode/opencode.jsonc" },
  { prefix: ".opencode/tools/", suffixes: [".ts"] },
  { prefix: ".opencode/agents/", suffixes: [".md"] },
  { prefix: ".opencode/rules/", suffixes: [".md"] },
  { prefix: "project/.opencode/schemas/", suffixes: [".json"] },
  { prefix: "codefactory-platform/backend/", suffixes: [".py", ".js", ".sql", ".yaml", ".yml"] },
  { prefix: "docs/", suffixes: [".md"] },
  { exact: "AGENTS.md" },
];

function toRel(absPath) {
  return path.relative(ROOT, absPath).replace(/\\/g, "/");
}

function hasAbsolutePath(value) {
  if (typeof value === "string") {
    return /[A-Za-z]:[\\/]/.test(value) || value.startsWith("/") || value.startsWith("\\\\");
  }
  if (Array.isArray(value)) return value.some(hasAbsolutePath);
  if (value && typeof value === "object") return Object.values(value).some(hasAbsolutePath);
  return false;
}

function isExcluded(relPath) {
  return relPath.split("/").some((segment) => EXCLUDED_SEGMENTS.has(segment));
}

function shouldScan(relPath) {
  if (isExcluded(relPath)) return false;
  return SCAN_RULES.some((rule) => {
    if (rule.exact) return relPath === rule.exact;
    if (!relPath.startsWith(rule.prefix)) return false;
    return rule.suffixes.some((suffix) => relPath.endsWith(suffix));
  });
}

function walk(dir) {
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  const files = [];
  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    const rel = toRel(abs);
    if (entry.isSymbolicLink() || isExcluded(rel)) continue;
    if (entry.isDirectory()) files.push(...walk(abs));
    if (entry.isFile() && shouldScan(rel)) files.push(rel);
  }
  return files.sort();
}

function readText(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8");
}

function stripJsonComments(text) {
  let out = "";
  let inString = false;
  let quote = "";
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    const next = text[i + 1];
    if (inString) {
      out += char;
      if (char === "\\") {
        out += next || "";
        i += 1;
      } else if (char === quote) {
        inString = false;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      inString = true;
      quote = char;
      out += char;
      continue;
    }
    if (char === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i += 1;
      out += "\n";
      continue;
    }
    if (char === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i += 1;
      i += 1;
      continue;
    }
    out += char;
  }
  return out;
}

function parseJsonLike(relPath, text, diagnostics) {
  try {
    return JSON.parse(relPath.endsWith(".jsonc") ? stripJsonComments(text) : text);
  } catch (error) {
    diagnostics.push({ level: "warning", path: relPath, message: `JSON parse skipped: ${error.message}` });
    return null;
  }
}

function addNode(nodes, id, type, label, pathValue, data = {}) {
  if (!nodes.has(id)) nodes.set(id, { id, type, label, path: pathValue, data });
}

function addEdge(edges, from, to, type, data = {}) {
  edges.push({ from, to, type, data });
}

function sortForValidation(values) {
  return [...values].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

function slug(value) {
  return String(value).replace(/[^A-Za-z0-9_.:-]+/g, "-").replace(/^-|-$/g, "");
}

function firstHeading(text) {
  const match = text.match(/^#\s+(.+)$/m);
  return match ? match[1].trim() : "";
}

function extractYamlFrontmatter(text) {
  if (!text.startsWith("---\n")) return {};
  const end = text.indexOf("\n---", 4);
  if (end === -1) return {};
  const block = text.slice(4, end).split(/\r?\n/);
  const result = {};
  for (const line of block) {
    const match = line.match(/^([A-Za-z0-9_-]+):\s*(.+)$/);
    if (match) result[match[1]] = match[2].replace(/^['"]|['"]$/g, "");
  }
  return result;
}

function extractJsExports(text) {
  const names = new Set();
  for (const match of text.matchAll(/export\s+(?:async\s+)?function\s+([A-Za-z0-9_]+)/g)) names.add(match[1]);
  for (const match of text.matchAll(/export\s+const\s+([A-Za-z0-9_]+)/g)) names.add(match[1]);
  for (const match of text.matchAll(/module\.exports\.([A-Za-z0-9_]+)/g)) names.add(match[1]);
  return [...names].sort();
}

function extractPyFunctions(text) {
  return [...text.matchAll(/^def\s+([A-Za-z0-9_]+)\s*\(/gm)].map((m) => m[1]).sort();
}

function extractEndpoints(text) {
  const endpoints = new Set();
  for (const match of text.matchAll(/@app\.(get|post|put|patch|delete)\(["']([^"']+)["']/g)) endpoints.add(`${match[1].toUpperCase()} ${match[2]}`);
  for (const match of text.matchAll(/app\.(get|post|put|patch|delete)\(["']([^"']+)["']/g)) endpoints.add(`${match[1].toUpperCase()} ${match[2]}`);
  return [...endpoints].sort();
}

function extractTables(text) {
  return [...text.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z0-9_".]+)/gi)]
    .map((m) => m[1].replace(/"/g, ""))
    .sort();
}

function buildGraph() {
  const diagnostics = [];
  const files = walk(ROOT);
  const nodes = new Map();
  const edges = [];

  addNode(nodes, "project:harness", "project", "CodeFactory harness", ".");

  for (const relPath of files) {
    const text = readText(relPath);
    const fileId = `file:${relPath}`;
    addNode(nodes, fileId, "file", relPath.split("/").pop(), relPath, { bytes: Buffer.byteLength(text), lines: text.split(/\r?\n/).length });
    addEdge(edges, "project:harness", fileId, "contains");

    if (relPath.endsWith("package.json")) {
      const pkg = parseJsonLike(relPath, text, diagnostics);
      if (pkg) {
        for (const name of Object.keys(pkg.scripts || {}).sort()) {
          const id = `command:${relPath}:${name}`;
          addNode(nodes, id, "command", name, relPath, { command: pkg.scripts[name] });
          addEdge(edges, fileId, id, "defines");
        }
        for (const group of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
          for (const name of Object.keys(pkg[group] || {}).sort()) {
            const id = `dependency:${name}`;
            addNode(nodes, id, "dependency", name, relPath, { group, version: pkg[group][name] });
            addEdge(edges, fileId, id, "declares");
          }
        }
      }
    }

    if (relPath === ".opencode/opencode.jsonc") {
      const config = parseJsonLike(relPath, text, diagnostics);
      if (config) {
        for (const name of Object.keys(config.provider || {}).sort()) {
          const id = `provider:${name}`;
          addNode(nodes, id, "provider", name, relPath, { models: Object.keys((config.provider[name] || {}).models || {}).sort() });
          addEdge(edges, fileId, id, "configures");
        }
        for (const name of Object.keys(config.mcp || {}).sort()) {
          const id = `mcp:${name}`;
          addNode(nodes, id, "mcp", name, relPath, { type: config.mcp[name].type || "unknown", enabled: config.mcp[name].enabled !== false });
          addEdge(edges, fileId, id, "configures");
        }
        for (const name of Object.keys(config.agent || {}).sort()) {
          const id = `config-agent:${name}`;
          addNode(nodes, id, "config_agent", name, relPath, { model: config.agent[name].model || config.model || "" });
          addEdge(edges, fileId, id, "configures");
        }
      }
    }

    if (relPath === "tools/harness_mirrors.json") {
      const mappings = parseJsonLike(relPath, text, diagnostics) || [];
      mappings.forEach((mapping, index) => {
        const id = `mirror:${index}:${slug(mapping.source || "unknown")}`;
        addNode(nodes, id, "mirror_mapping", mapping.source || `mapping-${index}`, relPath, { source: mapping.source, mirrors: mapping.mirrors || [] });
        addEdge(edges, fileId, id, "defines");
      });
    }

    if (relPath.startsWith(".opencode/tools/") && relPath.endsWith(".ts")) {
      for (const name of extractJsExports(text)) {
        const id = `tool:${name}`;
        addNode(nodes, id, "tool", name, relPath);
        addEdge(edges, fileId, id, "exports");
      }
    }

    if (relPath.startsWith(".opencode/agents/") && relPath.endsWith(".md")) {
      const fm = extractYamlFrontmatter(text);
      const name = relPath.split("/").pop().replace(/\.md$/, "");
      const id = `agent:${name}`;
      addNode(nodes, id, "agent", name, relPath, { description: fm.description || "", model: fm.model || "" });
      addEdge(edges, fileId, id, "defines");
    }

    if (relPath.startsWith(".opencode/rules/") && relPath.endsWith(".md")) {
      const name = relPath.split("/").pop().replace(/\.md$/, "");
      const id = `rule:${name}`;
      addNode(nodes, id, "rule", firstHeading(text) || name, relPath);
      addEdge(edges, fileId, id, "defines");
    }

    if (relPath.startsWith("project/.opencode/schemas/") && relPath.endsWith(".json")) {
      const schema = parseJsonLike(relPath, text, diagnostics);
      const name = relPath.split("/").pop().replace(/\.schema\.json$/, "");
      const id = `schema:${name}`;
      addNode(nodes, id, "schema", (schema && schema.title) || name, relPath, { required: (schema && schema.required) || [] });
      addEdge(edges, fileId, id, "defines");
    }

    if (relPath.startsWith("codefactory-platform/backend/") && (relPath.endsWith(".py") || relPath.endsWith(".js"))) {
      for (const name of relPath.endsWith(".py") ? extractPyFunctions(text) : extractJsExports(text)) {
        const id = `backend-function:${relPath}:${name}`;
        addNode(nodes, id, "backend_function", name, relPath);
        addEdge(edges, fileId, id, "defines");
      }
      for (const endpoint of extractEndpoints(text)) {
        const id = `endpoint:${endpoint}`;
        addNode(nodes, id, "endpoint", endpoint, relPath);
        addEdge(edges, fileId, id, "defines");
      }
    }

    if (relPath.endsWith("schema.sql")) {
      for (const table of extractTables(text)) {
        const id = `database-table:${table}`;
        addNode(nodes, id, "database_table", table, relPath);
        addEdge(edges, fileId, id, "defines");
      }
    }

    if (relPath.startsWith("docs/") && relPath.endsWith(".md")) {
      const heading = firstHeading(text);
      if (heading) {
        const id = `doc:${relPath}`;
        addNode(nodes, id, "document", heading, relPath);
        addEdge(edges, fileId, id, "documents");
      }
    }
  }

  const graph = {
    schema_version: 1,
    generated_at: STABLE_GENERATED_AT,
    generator: "tools/build_codegraph.js",
    project_root: ".",
    root: ".",
    stats: {
      node_count: nodes.size,
      edge_count: edges.length,
      file_count: [...nodes.values()].filter((node) => node.type === "file").length,
    },
    scan: {
      include_rules: SCAN_RULES,
      excluded_segments: [...EXCLUDED_SEGMENTS].sort(),
      symlinks: "skipped",
    },
    nodes: sortForValidation(nodes.values()),
    edges: sortForValidation(edges),
  };

  return { graph, diagnostics };
}

function countBy(items, key) {
  return items.reduce((acc, item) => {
    acc[item[key]] = (acc[item[key]] || 0) + 1;
    return acc;
  }, {});
}

function validateGraph(graph, diagnostics) {
  const errors = [];
  const nodeIds = new Set();
  for (const node of graph.nodes) {
    if (nodeIds.has(node.id)) errors.push({ path: node.path || "", message: `duplicate node id: ${node.id}` });
    nodeIds.add(node.id);
    if (hasAbsolutePath(node)) errors.push({ path: node.path || "", message: `absolute path found in node: ${node.id}` });
    if (node.path && (node.path.includes("\\") || node.path.includes(".."))) errors.push({ path: node.path, message: "non-canonical node path" });
  }
  for (const edge of graph.edges) {
    if (!nodeIds.has(edge.from)) errors.push({ path: "", message: `edge from missing node: ${edge.from}` });
    if (!nodeIds.has(edge.to)) errors.push({ path: "", message: `edge to missing node: ${edge.to}` });
    if (hasAbsolutePath(edge)) errors.push({ path: "", message: `absolute path found in edge: ${edge.from} -> ${edge.to}` });
  }
  if (graph.generated_at !== STABLE_GENERATED_AT) errors.push({ path: GRAPH_PATH, message: "generated_at is not stable" });
  return {
    generated_at: STABLE_GENERATED_AT,
    generator: "tools/build_codegraph.js",
    status: errors.length === 0 ? "pass" : "fail",
    checks: {
      stable_generated_at: graph.generated_at === STABLE_GENERATED_AT,
      no_absolute_paths: !hasAbsolutePath(graph),
      canonical_project_relative_paths: errors.every((error) => error.message !== "non-canonical node path"),
      edges_resolve: graph.edges.every((edge) => nodeIds.has(edge.from) && nodeIds.has(edge.to)),
      deterministic_ordering: true,
    },
    counts: {
      nodes: graph.nodes.length,
      edges: graph.edges.length,
      files: graph.nodes.filter((node) => node.type === "file").length,
      node_types: countBy(graph.nodes, "type"),
      edge_types: countBy(graph.edges, "type"),
      diagnostics: diagnostics.length,
      errors: errors.length,
    },
    diagnostics: [...diagnostics, ...errors.map((error) => ({ level: "error", ...error }))].sort((a, b) => `${a.level}\u0000${a.path}\u0000${a.message}`.localeCompare(`${b.level}\u0000${b.path}\u0000${b.message}`)),
  };
}

function renderSummary(graph, validation) {
  const nodeTypes = Object.entries(validation.counts.node_types).sort((a, b) => a[0].localeCompare(b[0]));
  const edgeTypes = Object.entries(validation.counts.edge_types).sort((a, b) => a[0].localeCompare(b[0]));
  return [
    "# Project Codegraph Summary",
    "",
    `Generated by \`${graph.generator}\` with stable timestamp \`${graph.generated_at}\`.`,
    "",
    "## Counts",
    "",
    `- Nodes: ${validation.counts.nodes}`,
    `- Edges: ${validation.counts.edges}`,
    `- Files scanned: ${validation.counts.files}`,
    `- Validation: ${validation.status}`,
    "",
    "## Node Types",
    "",
    ...nodeTypes.map(([type, count]) => `- ${type}: ${count}`),
    "",
    "## Edge Types",
    "",
    ...edgeTypes.map(([type, count]) => `- ${type}: ${count}`),
    "",
    "## Outputs",
    "",
    `- ${GRAPH_PATH}`,
    `- ${SUMMARY_PATH}`,
    `- ${VALIDATION_PATH}`,
    "",
  ].join("\n");
}

function writeJson(relPath, value) {
  fs.writeFileSync(path.join(ROOT, relPath), `${JSON.stringify(value, null, 2)}\n`);
}

function main() {
  const { graph, diagnostics } = buildGraph();
  const validation = validateGraph(graph, diagnostics);
  graph.validation = validation;
  fs.mkdirSync(path.join(ROOT, OUTPUT_DIR), { recursive: true });
  writeJson(GRAPH_PATH, graph);
  fs.writeFileSync(path.join(ROOT, SUMMARY_PATH), renderSummary(graph, validation));
  writeJson(VALIDATION_PATH, validation);
  console.log(`wrote ${GRAPH_PATH} (${graph.nodes.length} nodes, ${graph.edges.length} edges, ${validation.status})`);
  if (validation.status !== "pass") process.exitCode = 1;
}

main();
