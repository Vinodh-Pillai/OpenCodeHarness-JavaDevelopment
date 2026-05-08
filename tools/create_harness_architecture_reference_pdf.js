const fs = require("fs")
const path = require("path")

const root = path.resolve(__dirname, "..")
const source = path.join(root, "docs", "codefactory-harness-architecture-and-claude-code-reference.md")
const output = path.join(root, "docs", "codefactory-harness-architecture-and-claude-code-reference.pdf")

function escapePdfText(text) {
  return text.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)")
}

function stripMarkdown(line) {
  return line
    .replace(/^#{1,6}\s+/, "")
    .replace(/^\d+\.\s+/, "")
    .replace(/^-\s+/, "- ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\[([^\]]+)\]\([^\)]+\)/g, "$1")
}

function wrapLine(line, width) {
  if (!line.trim()) return [""]
  const words = stripMarkdown(line).split(/\s+/)
  const lines = []
  let current = ""
  for (const word of words) {
    const next = current ? `${current} ${word}` : word
    if (next.length > width && current) {
      lines.push(current)
      current = word
    } else {
      current = next
    }
  }
  if (current) lines.push(current)
  return lines
}

const markdown = fs.readFileSync(source, "utf8").replace(/\r\n/g, "\n")
const renderedLines = []
let inFence = false

renderedLines.push({ text: "CodeFactory Harness Architecture And Claude Code Reference Analysis", heading: true, title: true })
renderedLines.push({ text: "Generated: 2026-05-07", heading: false })
renderedLines.push({ text: "", heading: false })

for (const rawLine of markdown.split("\n")) {
  if (/^# CodeFactory Harness Architecture/.test(rawLine)) continue
  if (/^```/.test(rawLine)) {
    inFence = !inFence
    renderedLines.push({ text: "", heading: false })
    continue
  }
  const isHeading = !inFence && /^#{1,3}\s+/.test(rawLine)
  const wrapped = wrapLine(rawLine, isHeading ? 66 : 88)
  for (const line of wrapped) renderedLines.push({ text: line, heading: isHeading })
  if (isHeading) renderedLines.push({ text: "", heading: false })
}

const pageHeight = 792
const marginTop = 54
const marginLeft = 54
const lineHeight = 13
const linesPerPage = Math.floor((pageHeight - marginTop - 54) / lineHeight)
const pages = []
for (let i = 0; i < renderedLines.length; i += linesPerPage) {
  pages.push(renderedLines.slice(i, i + linesPerPage))
}

const objects = []
function addObject(body) {
  objects.push(body)
  return objects.length
}

const fontObj = addObject("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")
const pageRefs = []

for (const pageLines of pages) {
  const commands = ["BT", "/F1 10 Tf", `${marginLeft} ${pageHeight - marginTop} Td`]
  for (const line of pageLines) {
    commands.push(line.title ? "/F1 16 Tf" : line.heading ? "/F1 12 Tf" : "/F1 10 Tf")
    commands.push(`(${escapePdfText(line.text)}) Tj`)
    commands.push(`0 -${line.title ? 18 : lineHeight} Td`)
  }
  commands.push("ET")
  const stream = commands.join("\n")
  const contentObj = addObject(`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`)
  const pageObj = addObject(`<< /Type /Page /Parent 0 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontObj} 0 R >> >> /Contents ${contentObj} 0 R >>`)
  pageRefs.push(pageObj)
}

const pagesObj = addObject(`<< /Type /Pages /Kids [${pageRefs.map((ref) => `${ref} 0 R`).join(" ")}] /Count ${pageRefs.length} >>`)
for (const ref of pageRefs) {
  objects[ref - 1] = objects[ref - 1].replace("/Parent 0 0 R", `/Parent ${pagesObj} 0 R`)
}
const catalogObj = addObject(`<< /Type /Catalog /Pages ${pagesObj} 0 R >>`)

let pdf = "%PDF-1.4\n"
const offsets = [0]
for (let i = 0; i < objects.length; i++) {
  offsets.push(Buffer.byteLength(pdf))
  pdf += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`
}
const xrefOffset = Buffer.byteLength(pdf)
pdf += `xref\n0 ${objects.length + 1}\n`
pdf += "0000000000 65535 f \n"
for (let i = 1; i < offsets.length; i++) {
  pdf += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`
}
pdf += `trailer\n<< /Size ${objects.length + 1} /Root ${catalogObj} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`

fs.writeFileSync(output, pdf, "binary")
console.log(output)
