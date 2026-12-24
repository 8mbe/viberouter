const root = import.meta.dir
const read = (file: string) => Bun.file(root + "/" + file).text()
const concepts = [
  { id: "codex", name: "Codex" },
  { id: "sonnet", name: "Claude Sonnet 5.6" },
  { id: "neon", name: "Gemini Neon" },
]
const designs = await Promise.all(
  concepts.map(async (concept) => ({
    ...concept,
    source: await read(concept.id === "neon" ? "../../../index.html" : concept.id + ".html"),
  })),
)
const data = JSON.stringify(designs).replaceAll("<", "\\u003c")
const gallery = (await read("gallery.html")).replace(
  /(id="design-data">)\s*\[\s*\]\s*<\/script>/,
  (_, tag) => tag + data + "</script>",
)
await Bun.write(root + "/index.html", gallery)
