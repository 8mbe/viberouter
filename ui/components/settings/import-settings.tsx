import React, { useRef, useState } from "react"
import { AlertCircle, CheckCircle2, FileJson, FolderSearch, Upload } from "lucide-react"
import { toast } from "sonner"
import { formatError, readErrorBody } from "@/lib/types"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Spinner } from "@/components/ui/spinner"

type ImportedProxy = {
  label: string
  address: string
}

type ImportedEndpoint = {
  label: string
  provider: string
  url: string
  hasKey: boolean
  proxyLabel?: string
}

type SkippedGroup = {
  provider: string
  authType: string
  count: number
  reason: string
}

type ImportReport = {
  applied: boolean
  source: string
  proxiesToAdd: ImportedProxy[]
  proxiesSkipped: number
  endpointsToAdd: ImportedEndpoint[]
  endpointsSkippedDuplicates: number
  skippedGroups: SkippedGroup[]
  proxyLinksApplied: number
}

export function ImportSettings({ onImported }: { onImported: () => Promise<void> }) {
  const [sqlitePath, setSqlitePath] = useState("~/.9router/db/data.sqlite")
  const [jsonPayload, setJsonPayload] = useState<unknown>(null)
  const [jsonName, setJsonName] = useState("")
  const [busy, setBusy] = useState<"preview" | "apply" | null>(null)
  const [error, setError] = useState("")
  const [report, setReport] = useState<ImportReport | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)

  async function runImport(apply: boolean, body: { path?: string; payload?: unknown }) {
    setError("")
    setBusy(apply ? "apply" : "preview")
    try {
      const res = await fetch("/api/import/9router", {
        method: "POST",
        headers: {
          "X-VibeRouter": "dashboard",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ ...body, apply }),
      })
      if (!res.ok) {
        throw Error(await readErrorBody(res, apply ? "import 9router data" : "preview 9router import"))
      }
      const next = (await res.json()) as ImportReport
      setReport(next)
      if (apply) {
        await onImported()
        toast.success(
          `Imported ${next.endpointsToAdd.length} endpoints and ${next.proxiesToAdd.length} proxies`,
        )
      }
    } catch (e) {
      setError(formatError(e, apply ? "import 9router data" : "preview 9router import"))
    } finally {
      setBusy(null)
    }
  }

  function currentBody() {
    if (jsonPayload != null) return { payload: jsonPayload }
    const trimmed = sqlitePath.trim()
    return trimmed ? { path: trimmed } : {}
  }

  async function handleFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    if (!file) return
    setError("")
    try {
      const text = await file.text()
      const parsed = JSON.parse(text)
      setJsonPayload(parsed)
      setJsonName(file.name)
      setReport(null)
      await runImport(false, { payload: parsed })
    } catch {
      setJsonPayload(null)
      setJsonName("")
      setError("Could not parse JSON file. Select a backup exported from 9router.")
    }
  }

  const totalToAdd = report ? report.endpointsToAdd.length + report.proxiesToAdd.length : 0

  return (
    <section className="flex flex-col gap-4">
      <div className="flex flex-col gap-1">
        <h2 className="text-lg font-semibold tracking-tight">Import from 9router</h2>
        <p className="text-sm text-muted-foreground">
          Preview and merge OpenAI/Anthropic-compatible API endpoints, supported LLM API keys, and
          saved proxies from a 9router SQLite database or JSON backup. Existing VibeRouter entries
          are kept and duplicates are skipped.
        </p>
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <FolderSearch className="size-4 text-muted-foreground" />
              Local SQLite database
            </CardTitle>
            <CardDescription>
              Reads <code className="font-mono text-xs">data.sqlite</code> read-only using{" "}
              <code className="font-mono text-xs">sqlite3</code>.
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="ninerouter-sqlite-path">Database path</Label>
              <Input
                id="ninerouter-sqlite-path"
                value={sqlitePath}
                onChange={e => {
                  setSqlitePath(e.target.value)
                  if (jsonPayload != null) {
                    setJsonPayload(null)
                    setJsonName("")
                  }
                }}
                placeholder="/home/you/.9router/db/data.sqlite"
                className="font-mono text-xs"
              />
            </div>
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy !== null}
                onClick={() => {
                  setJsonPayload(null)
                  setJsonName("")
                  void runImport(false, { path: sqlitePath.trim() || undefined })
                }}
              >
                {busy === "preview" && jsonPayload == null ? (
                  <>
                    <Spinner data-icon="inline-start" />
                    Scanning…
                  </>
                ) : (
                  "Preview import"
                )}
              </Button>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <FileJson className="size-4 text-muted-foreground" />
              JSON backup export
            </CardTitle>
            <CardDescription>
              Upload a backup downloaded from 9router&apos;s{" "}
              <code className="font-mono text-xs">/api/settings/database</code> endpoint.
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            <input
              ref={fileRef}
              type="file"
              accept="application/json,.json"
              className="hidden"
              onChange={e => void handleFile(e)}
            />
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy !== null}
                onClick={() => fileRef.current?.click()}
              >
                <Upload data-icon="inline-start" />
                {jsonName ? "Choose another JSON" : "Upload JSON backup"}
              </Button>
              {jsonName && (
                <Badge variant="secondary" className="font-mono text-[11px]">
                  {jsonName}
                </Badge>
              )}
            </div>
            {jsonPayload != null && (
              <p className="text-xs text-muted-foreground">
                Loaded backup ready to preview or import. No secrets are returned by the server.
              </p>
            )}
          </CardContent>
        </Card>
      </div>

      {error && (
        <Alert variant="destructive">
          <AlertCircle />
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      {report && (
        <Card>
          <CardHeader className="flex flex-col gap-3 sm:grid">
            <div className="flex flex-wrap items-center gap-2">
              <CardTitle>
                {report.applied ? "Import complete" : "Import preview"}
              </CardTitle>
              <Badge variant={report.applied ? "success" : "secondary"}>
                {report.applied ? (
                  <>
                    <CheckCircle2 data-icon="inline-start" />
                    Applied
                  </>
                ) : (
                  "Dry run"
                )}
              </Badge>
            </div>
            <CardDescription className="break-all font-mono text-xs">{report.source}</CardDescription>
            {!report.applied && totalToAdd > 0 && (
              <CardAction className="justify-self-start sm:justify-self-end">
                <Button
                  type="button"
                  size="sm"
                  disabled={busy !== null}
                  onClick={() => void runImport(true, currentBody())}
                >
                  {busy === "apply" ? (
                    <>
                      <Spinner data-icon="inline-start" />
                      Importing…
                    </>
                  ) : (
                    `Import ${report.endpointsToAdd.length} endpoints & ${report.proxiesToAdd.length} proxies`
                  )}
                </Button>
              </CardAction>
            )}
          </CardHeader>
          <CardContent className="flex flex-col gap-5 text-sm">
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <div className="rounded-xl border bg-muted/35 p-3">
                <div className="text-xs text-muted-foreground">Endpoints to add</div>
                <div className="mt-1 text-xl font-semibold tabular-nums">
                  {report.endpointsToAdd.length}
                </div>
              </div>
              <div className="rounded-xl border bg-muted/35 p-3">
                <div className="text-xs text-muted-foreground">Proxies to add</div>
                <div className="mt-1 text-xl font-semibold tabular-nums">
                  {report.proxiesToAdd.length}
                </div>
              </div>
              <div className="rounded-xl border bg-muted/35 p-3">
                <div className="text-xs text-muted-foreground">Duplicates skipped</div>
                <div className="mt-1 text-xl font-semibold tabular-nums">
                  {report.endpointsSkippedDuplicates + report.proxiesSkipped}
                </div>
              </div>
              <div className="rounded-xl border bg-muted/35 p-3">
                <div className="text-xs text-muted-foreground">Proxy links preserved</div>
                <div className="mt-1 text-xl font-semibold tabular-nums">
                  {report.proxyLinksApplied}
                </div>
              </div>
            </div>

            {report.proxiesToAdd.length > 0 && (
              <div className="flex flex-col gap-2">
                <h3 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                  Proxies ({report.proxiesToAdd.length})
                </h3>
                <div className="flex flex-wrap gap-2">
                  {report.proxiesToAdd.map(p => (
                    <Badge key={`${p.label}-${p.address}`} variant="outline" className="font-mono text-[11px]">
                      {p.label} · {p.address}
                    </Badge>
                  ))}
                </div>
              </div>
            )}

            {report.endpointsToAdd.length > 0 && (
              <div className="flex flex-col gap-2">
                <h3 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                  Endpoints ({report.endpointsToAdd.length})
                </h3>
                <div className="max-h-64 overflow-y-auto rounded-xl border">
                  <table className="w-full text-left text-xs">
                    <thead className="sticky top-0 border-b bg-muted/60 text-muted-foreground">
                      <tr>
                        <th className="px-3 py-2 font-medium">Label</th>
                        <th className="px-3 py-2 font-medium">Type</th>
                        <th className="px-3 py-2 font-medium">Base URL</th>
                        <th className="px-3 py-2 font-medium">Proxy</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y">
                      {report.endpointsToAdd.map((ep, i) => (
                        <tr key={`${ep.label}-${ep.url}-${i}`}>
                          <td className="px-3 py-1.5 font-medium">{ep.label}</td>
                          <td className="px-3 py-1.5 text-muted-foreground">{ep.provider}</td>
                          <td className="px-3 py-1.5 font-mono text-[11px] text-muted-foreground">
                            {ep.url}
                          </td>
                          <td className="px-3 py-1.5 text-muted-foreground">
                            {ep.proxyLabel || "—"}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {report.skippedGroups.length > 0 && (
              <div className="flex flex-col gap-2">
                <h3 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                  Skipped items
                </h3>
                <div className="rounded-xl border">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b bg-muted/60 text-muted-foreground">
                      <tr>
                        <th className="px-3 py-2 font-medium">Provider</th>
                        <th className="px-3 py-2 font-medium">Auth</th>
                        <th className="px-3 py-2 text-right font-medium">Count</th>
                        <th className="px-3 py-2 font-medium">Reason</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y">
                      {report.skippedGroups.map(g => (
                        <tr key={`${g.provider}-${g.authType}-${g.reason}`}>
                          <td className="px-3 py-1.5 font-mono text-[11px]">{g.provider}</td>
                          <td className="px-3 py-1.5 text-muted-foreground">{g.authType}</td>
                          <td className="px-3 py-1.5 text-right tabular-nums">{g.count}</td>
                          <td className="px-3 py-1.5 text-muted-foreground">{g.reason}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </CardContent>
        </Card>
      )}
    </section>
  )
}
