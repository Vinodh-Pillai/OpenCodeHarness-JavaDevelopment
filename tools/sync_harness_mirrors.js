const fs = require("fs")
const path = require("path")

const root = path.resolve(__dirname, "..")
const hostGlobalRoot = path.join(process.env.USERPROFILE || process.env.HOME || "", ".config/opencode")
const manifestPath = path.join(root, "tools/harness_mirrors.json")
const mirrors = JSON.parse(fs.readFileSync(manifestPath, "utf8"))
const syncHostGlobal = process.argv.includes("--host-global") || process.env.CODEFACTORY_SYNC_HOST_GLOBAL === "1"

function absolute(relativePath) {
  if (path.isAbsolute(relativePath) || relativePath.includes("..")) throw new Error(`invalid mirror path: ${relativePath}`)
  return path.join(root, relativePath)
}

function hostGlobalMirror(relativePath) {
  const prefix = "global/.config/opencode/"
  if (!relativePath.startsWith(prefix) || !hostGlobalRoot) return null
  return path.join(hostGlobalRoot, relativePath.slice(prefix.length))
}

for (const entry of mirrors) {
  if (!entry.source || !Array.isArray(entry.mirrors)) throw new Error("invalid mirror manifest entry")
  const sourcePath = absolute(entry.source)
  const source = fs.readFileSync(sourcePath)
  for (const mirror of entry.mirrors) {
    const mirrorPath = absolute(mirror)
    fs.mkdirSync(path.dirname(mirrorPath), { recursive: true })
    fs.writeFileSync(mirrorPath, source)
    console.log(`${entry.source} -> ${mirror}`)
    const hostPath = hostGlobalMirror(mirror)
    if (hostPath && syncHostGlobal) {
      fs.mkdirSync(path.dirname(hostPath), { recursive: true })
      fs.writeFileSync(hostPath, source)
      console.log(`${entry.source} -> ${hostPath}`)
    } else if (hostPath) {
      console.log(`${entry.source} -> ${hostPath} skipped; pass --host-global or CODEFACTORY_SYNC_HOST_GLOBAL=1`)
    }
  }
}
