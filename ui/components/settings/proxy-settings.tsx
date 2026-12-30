import React, { useEffect, useRef, useState } from "react"
import { Eye, EyeOff, Plus } from "lucide-react"
import {
  buildAccountAliases,
  formatError,
  names,
  proxyMode,
  validateProxyUrl,
  type Connection,
  type EmailDisplay,
  type SavedProxy,
  type Snapshot,
} from "@/lib/types"
import { AccountName, ProviderIcon } from "@/components/brand-icons"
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
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@/components/ui/input-group"
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Separator } from "@/components/ui/separator"
import { Spinner } from "@/components/ui/spinner"

export function ProxySettings({
  data,
  accounts,
  endpoints,
  emailDisplay = "no",
  save,
}: {
  data: Snapshot
  accounts: Connection[]
  endpoints: Connection[]
  emailDisplay?: EmailDisplay
  save: (body: object) => Promise<void>
}) {
  const cliAliases = buildAccountAliases(accounts)
  const [editing, setEditing] = useState<string>()
  const [label, setLabel] = useState("")
  const [url, setUrl] = useState("")
  const [showUrl, setShowUrl] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const urlError = url.trim() || editing === "" ? validateProxyUrl(url) : ""

  function start(proxy?: SavedProxy) {
    setEditing(proxy?.id ?? "")
    setLabel(proxy?.label ?? "")
    setUrl("")
    setShowUrl(false)
    setError("")
  }

  async function submit(body: object) {
    setBusy(true)
    setError("")
    try {
      await save(body)
      setEditing(undefined)
      setUrl("")
      setShowUrl(false)
    } catch (e) {
      setError(formatError(e, "save proxy settings"))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="flex flex-col gap-4">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex flex-col gap-1">
          <h2 className="text-lg font-semibold tracking-tight">Proxies</h2>
          <p className="text-sm text-muted-foreground">
            Configure outbound HTTP or SOCKS proxies and assign them globally or per connection.
          </p>
        </div>
      </div>

      <div className="flex flex-col gap-4">
      <Card>
        <CardHeader>
          <CardTitle>Saved proxies</CardTitle>
          <CardDescription>
            Use HTTP, HTTPS, SOCKS5 or SOCKS5H. Put{" "}
            <code className="font-mono text-xs text-foreground">{"{sessionId}"}</code> in the proxy URL to request a pinned session, for example{" "}
            <code className="break-all font-mono text-xs text-foreground">
              {"http://user-session-{sessionId}:password@host:8080"}
            </code>
            . API clients can send{" "}
            <code className="font-mono text-xs text-foreground">X-Session-Id</code> to reuse a pin.
          </CardDescription>
          <CardAction>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy || editing !== undefined}
              onClick={() => start()}
            >
              <Plus data-icon="inline-start" />
              Add proxy
            </Button>
          </CardAction>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {data.savedProxies.length === 0 && editing === undefined && (
            <p className="text-sm text-muted-foreground">No saved proxies yet.</p>
          )}

          {data.savedProxies.map((proxy, idx) => (
            <React.Fragment key={proxy.id}>
              {idx > 0 && <Separator />}
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div className="flex min-w-0 flex-col gap-0.5">
                  <span className="truncate text-sm font-medium">{proxy.label}</span>
                  <span className="truncate font-mono text-xs text-muted-foreground">
                    {proxy.address}
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={busy || editing !== undefined}
                    aria-label={`Edit ${proxy.label}`}
                    onClick={() => start(proxy)}
                  >
                    Edit
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={busy || editing !== undefined}
                    aria-label={`Remove ${proxy.label}`}
                    onClick={() => void submit({ action: "delete-proxy", id: proxy.id })}
                  >
                    Remove
                  </Button>
                </div>
              </div>
            </React.Fragment>
          ))}

          {editing !== undefined && (
            <>
              {data.savedProxies.length > 0 && <Separator />}
              <form
                noValidate
                onSubmit={e => {
                  e.preventDefault()
                  if (!busy && label.trim() && !urlError) {
                    void submit({ action: "save-proxy", id: editing, label, url })
                  }
                }}
              >
                <FieldGroup className="gap-4">
                  <Field>
                    <FieldLabel htmlFor="saved-proxy-name">Name</FieldLabel>
                    <Input
                      id="saved-proxy-name"
                      maxLength={80}
                      autoFocus
                      value={label}
                      onChange={e => setLabel(e.target.value)}
                    />
                  </Field>
                  <Field data-invalid={!!url.trim() && !!urlError || undefined}>
                    <FieldLabel htmlFor="saved-proxy-url">Proxy URL</FieldLabel>
                    <InputGroup>
                      <InputGroupInput
                        id="saved-proxy-url"
                        type={showUrl ? "text" : "password"}
                        autoComplete="new-password"
                        maxLength={2048}
                        placeholder={
                          editing
                            ? "Leave blank to keep the saved URL"
                            : "http://user:password@host:8080"
                        }
                        value={url}
                        aria-invalid={!!url.trim() && !!urlError || undefined}
                        aria-describedby={
                          url.trim() && urlError ? "saved-proxy-url-error" : undefined
                        }
                        onChange={e => setUrl(e.target.value)}
                      />
                      <InputGroupAddon align="inline-end">
                        <InputGroupButton
                          aria-label={showUrl ? "Hide proxy URL" : "Show proxy URL"}
                          onClick={() => setShowUrl(v => !v)}
                        >
                          {showUrl ? <EyeOff /> : <Eye />}
                        </InputGroupButton>
                      </InputGroupAddon>
                    </InputGroup>
                    <FieldDescription>
                      Supports <code className="font-mono text-xs">{"{sessionId}"}</code> placeholders for sticky sessions.
                    </FieldDescription>
                    {url.trim() && urlError && (
                      <FieldError id="saved-proxy-url-error">{urlError}</FieldError>
                    )}
                  </Field>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="submit"
                      disabled={busy || !label.trim() || !!urlError}
                      aria-busy={busy || undefined}
                    >
                      {busy ? (
                        <>
                          <Spinner data-icon="inline-start" />
                          Saving…
                        </>
                      ) : (
                        "Save proxy"
                      )}
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      disabled={busy}
                      onClick={() => {
                        setEditing(undefined)
                        setUrl("")
                        setShowUrl(false)
                        setError("")
                      }}
                    >
                      Cancel
                    </Button>
                  </div>
                </FieldGroup>
              </form>
            </>
          )}

          {error && (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Proxy assignments</CardTitle>
          <CardDescription>
            API requests use changes immediately. Relaunch CLI sessions to apply proxy changes.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-5">
          <ProxyRow data={data} save={save} />

          {([
            ["Accounts", accounts],
            ["API endpoints", endpoints],
          ] as const).map(
            ([title, connections]) =>
              connections.length > 0 && (
                <div key={title} className="flex flex-col gap-4">
                  <Separator />
                  <h3 className="text-sm font-medium text-muted-foreground">{title}</h3>
                  <div className="flex flex-col gap-4">
                    {connections.map((connection, idx) => (
                      <React.Fragment key={connection.id}>
                        {idx > 0 && <Separator />}
                        <ProxyRow
                          connection={connection}
                          alias={cliAliases[connection.id]}
                          emailDisplay={emailDisplay}
                          data={data}
                          save={save}
                        />
                      </React.Fragment>
                    ))}
                  </div>
                </div>
              ),
          )}
        </CardContent>
      </Card>
      </div>
    </section>
  )
}

function ProxyRow({
  connection,
  alias,
  emailDisplay = "no",
  data,
  save,
}: {
  connection?: Connection
  alias?: string
  emailDisplay?: EmailDisplay
  data: Snapshot
  save: (body: object) => Promise<void>
}) {
  const id = connection?.id ?? "global"
  const stored = data.proxies[id]
  const mode = proxyMode(stored, !!connection)
  const [editing, setEditing] = useState(false)
  const [url, setUrl] = useState("")
  const [showUrl, setShowUrl] = useState(false)
  const [touched, setTouched] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [savedOk, setSavedOk] = useState(false)
  const timer = useRef<number | undefined>(undefined)

  useEffect(() => () => window.clearTimeout(timer.current), [])

  const urlError = editing ? validateProxyUrl(url) : ""
  const title = connection ? `${names[connection.provider]} · ${connection.label}` : "Global proxy"

  async function apply(label: string) {
    setBusy(true)
    setError("")
    setSavedOk(false)
    try {
      await save({ action: "proxy", id, label, url: label === "custom" ? url.trim() : "" })
      setEditing(false)
      setUrl("")
      setShowUrl(false)
      setTouched(false)
      setSavedOk(true)
      window.clearTimeout(timer.current)
      timer.current = window.setTimeout(() => setSavedOk(false), 2500)
    } catch (e) {
      setError(formatError(e, "save proxy setting"))
    } finally {
      setBusy(false)
    }
  }

  function startEdit() {
    setUrl("")
    setShowUrl(false)
    setTouched(false)
    setError("")
    setEditing(true)
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex min-w-0 items-center gap-2.5">
          {connection && <ProviderIcon p={connection.provider} />}
          <span className="truncate text-sm font-medium">
            {connection ? (
              <>
                {names[connection.provider]} ·{" "}
                {alias ? (
                  <AccountName label={connection.label} alias={alias} display={emailDisplay} />
                ) : (
                  connection.label
                )}
              </>
            ) : (
              "Global proxy"
            )}
          </span>
          {savedOk && (
            <Badge variant="success" role="status">
              Saved
            </Badge>
          )}
        </div>
        <Select
          disabled={busy}
          value={editing ? "custom" : mode}
          onValueChange={v => {
            if (v === "custom") startEdit()
            else void apply(v)
          }}
        >
          <SelectTrigger aria-label={title} className="w-48">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectGroup>
              {connection && <SelectItem value="inherit">Use global</SelectItem>}
              <SelectItem value="direct">Direct</SelectItem>
              {data.savedProxies
                .filter(proxy => proxy.id !== "")
                .map(proxy => (
                  <SelectItem key={proxy.id} value={proxy.id}>
                    {proxy.label}
                  </SelectItem>
                ))}
              <SelectItem value="custom">Custom proxy</SelectItem>
            </SelectGroup>
          </SelectContent>
        </Select>
      </div>

      {editing ? (
        <form
          className="flex flex-col gap-2"
          noValidate
          onSubmit={e => {
            e.preventDefault()
            setTouched(true)
            if (!urlError) void apply("custom")
          }}
        >
          <div className="flex flex-wrap items-center gap-2">
            <InputGroup className="min-w-0 flex-1">
              <InputGroupInput
                aria-label="Proxy URL"
                type={showUrl ? "text" : "password"}
                autoComplete="new-password"
                autoFocus
                placeholder="http://user:password@host:port"
                value={url}
                aria-invalid={(touched && !!urlError) || undefined}
                aria-describedby={touched && urlError ? `proxy-err-${id}` : undefined}
                onChange={e => setUrl(e.target.value)}
                onBlur={() => setTouched(true)}
              />
              <InputGroupAddon align="inline-end">
                <InputGroupButton
                  aria-label={showUrl ? "Hide proxy URL" : "Show proxy URL"}
                  onClick={() => setShowUrl(v => !v)}
                >
                  {showUrl ? <EyeOff /> : <Eye />}
                </InputGroupButton>
              </InputGroupAddon>
            </InputGroup>
            <Button
              type="submit"
              disabled={busy || !!urlError}
              aria-busy={busy || undefined}
              title={busy ? "Saving proxy URL" : urlError || undefined}
            >
              {busy ? (
                <>
                  <Spinner data-icon="inline-start" />
                  Saving…
                </>
              ) : (
                "Apply"
              )}
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              title={busy ? "Saving proxy URL" : undefined}
              onClick={() => {
                setEditing(false)
                setUrl("")
                setShowUrl(false)
                setTouched(false)
                setError("")
              }}
            >
              Cancel
            </Button>
          </div>
          {touched && urlError && <FieldError id={`proxy-err-${id}`}>{urlError}</FieldError>}
        </form>
      ) : mode === "custom" ? (
        <div className="flex flex-wrap items-center gap-3">
          <span className="truncate font-mono text-xs text-muted-foreground">{stored}</span>
          <Button type="button" variant="outline" size="sm" onClick={startEdit}>
            Change
          </Button>
        </div>
      ) : null}

      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
    </div>
  )
}
