import React from "react"
import { AlertCircle, Logs as LogsIcon, Settings, Trash2 } from "lucide-react"
import {
  hasActiveLogFilters,
  names,
  when,
  type Category,
  type LogEntry,
  type LogSettings,
  type Page,
} from "@/lib/types"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import { Spinner } from "@/components/ui/spinner"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"

function statusVariant(status: number): "success" | "warning" | "destructive" | "outline" {
  if (status >= 200 && status < 300) return "success"
  if (status >= 300 && status < 400) return "outline"
  if (status >= 400 && status < 500) return "warning"
  return "destructive"
}

export interface LogsViewProps {
  logs: LogEntry[]
  logSettings: LogSettings
  pending: Record<string, string>
  rowErrors: Record<string, string>
  onOpenLogSettings: () => void
  onClearLogs: () => void
  onGo: (next: Page, nextCategory?: Category) => void
}

export function LogsView({
  logs,
  logSettings,
  pending,
  rowErrors,
  onOpenLogSettings,
  onClearLogs,
  onGo,
}: LogsViewProps) {
  const filtersActive = hasActiveLogFilters(logSettings)

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm tabular-nums text-muted-foreground">
            {logs.length} / {logSettings.maxEntries} {logs.length === 1 ? "entry" : "entries"}
          </span>
          {!logSettings.enabled ? (
            <Badge variant="warning">Logging paused</Badge>
          ) : filtersActive ? (
            <Badge variant="warning">Filters active</Badge>
          ) : null}
        </div>

        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" onClick={onOpenLogSettings}>
            <Settings data-icon="inline-start" />
            Log settings
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={logs.length === 0 || !!pending["clear-logs"]}
            aria-busy={!!pending["clear-logs"] || undefined}
            onClick={onClearLogs}
          >
            {pending["clear-logs"] ? (
              <>
                <Spinner data-icon="inline-start" />
                Clearing…
              </>
            ) : (
              <>
                <Trash2 data-icon="inline-start" />
                Clear logs
              </>
            )}
          </Button>
        </div>
      </div>

      {rowErrors["page:Logs"] && (
        <Alert variant="destructive">
          <AlertCircle />
          <AlertDescription>{rowErrors["page:Logs"]}</AlertDescription>
        </Alert>
      )}

      <Card>
        {!logs.length ? (
          <Empty className="border-0">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <LogsIcon />
              </EmptyMedia>
              {!logSettings.enabled ? (
                <>
                  <EmptyTitle>Request logging is paused</EmptyTitle>
                  <EmptyDescription>
                    Turn request logging back on in Log settings to record incoming traffic with
                    status codes and latency.
                  </EmptyDescription>
                </>
              ) : filtersActive ? (
                <>
                  <EmptyTitle>No matching requests logged</EmptyTitle>
                  <EmptyDescription>
                    Requests relayed through VibeRouter appear here unless excluded by your active
                    log filters.
                  </EmptyDescription>
                </>
              ) : (
                <>
                  <EmptyTitle>No API requests yet</EmptyTitle>
                  <EmptyDescription>
                    Requests relayed through VibeRouter appear here with status codes and header
                    latency once a client sends traffic.
                  </EmptyDescription>
                </>
              )}
            </EmptyHeader>
            <EmptyContent>
              <div className="flex flex-wrap items-center justify-center gap-2">
                {!logSettings.enabled || filtersActive ? (
                  <>
                    <Button onClick={onOpenLogSettings}>Open log settings</Button>
                    <Button variant="outline" onClick={() => onGo("APIs")}>
                      Manage APIs
                    </Button>
                  </>
                ) : (
                  <>
                    <Button onClick={() => onGo("Providers")}>Set up a provider</Button>
                    <Button variant="outline" onClick={() => onGo("APIs")}>
                      Manage APIs
                    </Button>
                  </>
                )}
              </div>
            </EmptyContent>
          </Empty>
        ) : (
          <CardContent className="px-0">
            <Table>
              <TableHeader>
                <TableRow className="hover:bg-transparent">
                  <TableHead className="pl-5">Time</TableHead>
                  <TableHead>Provider</TableHead>
                  <TableHead>Model</TableHead>
                  <TableHead>Path</TableHead>
                  <TableHead className="text-right">Status</TableHead>
                  <TableHead className="pr-5 text-right">Latency</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {logs.map((log, i) => (
                  <TableRow key={i}>
                    <TableCell className="pl-5 tabular-nums text-muted-foreground">
                      {when(log.time)}
                    </TableCell>
                    <TableCell className="font-medium text-foreground">
                      {log.label || names[log.provider]}
                    </TableCell>
                    <TableCell className="max-w-xs truncate font-mono text-xs text-muted-foreground">
                      {log.model || "—"}
                    </TableCell>
                    <TableCell className="max-w-xs truncate font-mono text-xs text-muted-foreground">
                      {log.path}
                    </TableCell>
                    <TableCell className="text-right">
                      <Badge variant={statusVariant(log.status)} className="tabular-nums">
                        {log.status}
                      </Badge>
                    </TableCell>
                    <TableCell className="pr-5 text-right tabular-nums text-muted-foreground">
                      {log.ms.toFixed(1)} ms
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </CardContent>
        )}
      </Card>
    </div>
  )
}
