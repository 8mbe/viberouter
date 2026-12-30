import React from "react"
import { Logs, Plug, Shield, SlidersHorizontal } from "lucide-react"
import type {
  Category,
  Connection,
  EmailDisplay,
  LogSettings,
  ModelTestSettings,
  Priorities,
  SchedulerSettings,
  Snapshot,
  StreamFooterSettings,
} from "@/lib/types"
import { Login } from "@/components/auth/login"
import { ImportSettings } from "@/components/settings/import-settings"
import { LimitsSettings } from "@/components/settings/limits-settings"
import { LogSettingsPanel } from "@/components/settings/log-settings"
import { ModelTestSettingsPanel } from "@/components/settings/model-test-settings"
import { ProxySettings } from "@/components/settings/proxy-settings"
import { RoutingSettings } from "@/components/settings/routing-settings"
import { StreamFooterSettingsPanel } from "@/components/settings/stream-footer-settings"
import { T3UsageSettings } from "@/components/settings/t3-usage-settings"
import { Card, CardContent } from "@/components/ui/card"
import { Separator } from "@/components/ui/separator"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"

const settingsTabs: {
  key: Category
  icon: React.ComponentType<{ className?: string }>
}[] = [
  { key: "General", icon: SlidersHorizontal },
  { key: "Logs", icon: Logs },
  { key: "Proxy & Login", icon: Shield },
  { key: "Integrations", icon: Plug },
]

export interface SettingsViewProps {
  data: Snapshot
  category: Category
  orderedEndpoints: Connection[]
  endpoints: Connection[]
  cliConnections: Connection[]
  autoRankEnabled: boolean
  logSettings: LogSettings
  modelTestSettings: ModelTestSettings
  streamFooter: StreamFooterSettings
  emailDisplay: EmailDisplay
  updated: number
  onSelectCategory: (tab: Category) => void
  onChangeEmailDisplay: (next: EmailDisplay) => void
  onAutoRank: (enabled: boolean) => Promise<void>
  onResetMetrics: () => Promise<void>
  onOpenAPIs: () => void
  onSavePriorities: (priorities: Priorities) => Promise<void>
  onSaveAutoStartLimits: (autoStartLimits: Record<string, boolean>) => Promise<void>
  onSaveLogSettings: (next: LogSettings) => Promise<void>
  onClearLogs: () => Promise<void>
  onSaveModelTestSettings: (next: ModelTestSettings) => Promise<void>
  onSaveStreamFooter: (next: StreamFooterSettings) => Promise<void>
  onSaveSchedulerSettings?: (next: SchedulerSettings) => Promise<void>
  onSaveProxy: (body: object) => Promise<void>
  onRefresh: () => Promise<void>
}

export function SettingsView({
  data,
  category,
  orderedEndpoints,
  endpoints,
  cliConnections,
  autoRankEnabled,
  logSettings,
  modelTestSettings,
  streamFooter,
  emailDisplay,
  updated,
  onSelectCategory,
  onChangeEmailDisplay,
  onAutoRank,
  onResetMetrics,
  onOpenAPIs,
  onSavePriorities,
  onSaveAutoStartLimits,
  onSaveLogSettings,
  onClearLogs,
  onSaveModelTestSettings,
  onSaveStreamFooter,
  onSaveSchedulerSettings,
  onSaveProxy,
  onRefresh,
}: SettingsViewProps) {
  return (
    <Tabs
      value={category}
      onValueChange={v => onSelectCategory(v as Category)}
      className="flex flex-col gap-6"
    >
      <div className="overflow-x-auto pb-1">
        <TabsList aria-label="Settings sections" className="group-data-horizontal/tabs:h-9">
          {settingsTabs.map(({ key, icon: Icon }) => (
            <TabsTrigger key={key} value={key} className="px-3.5">
              <Icon className="size-3.5" aria-hidden="true" />
              {key}
            </TabsTrigger>
          ))}
        </TabsList>
      </div>

      <TabsContent value="General">
        <div className="flex flex-col gap-8">
          <RoutingSettings
            endpoints={orderedEndpoints}
            cliConnections={cliConnections}
            saved={data.priorities}
            rules={data.rules}
            disabledModels={data.disabledModels}
            autoRank={autoRankEnabled}
            apiMetrics={data.apiMetrics}
            schedulerSettings={data.schedulerSettings}
            emailDisplay={emailDisplay}
            onAutoRank={onAutoRank}
            onResetMetrics={onResetMetrics}
            onSaveSchedulerSettings={onSaveSchedulerSettings}
            openAPIs={onOpenAPIs}
            save={onSavePriorities}
          />
          <Separator />
          <LimitsSettings
            data={data}
            accounts={cliConnections}
            emailDisplay={emailDisplay}
            updated={updated}
            save={onSaveAutoStartLimits}
          />
          <Separator />
          <ModelTestSettingsPanel
            settings={modelTestSettings}
            save={onSaveModelTestSettings}
          />
          <Separator />
          <StreamFooterSettingsPanel
            settings={streamFooter}
            save={onSaveStreamFooter}
          />
          <Separator />
          <section className="flex flex-col gap-4">
            <div className="flex flex-col gap-1">
              <h2 className="text-lg font-semibold tracking-tight">Privacy &amp; display</h2>
              <p className="text-sm text-muted-foreground">
                Control whether account identifiers appear in the dashboard.
              </p>
            </div>
            <Card>
              <CardContent className="py-4">
                <div className="flex flex-wrap items-center justify-between gap-4">
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <span className="text-sm font-medium">Show email</span>
                    <span className="text-xs text-muted-foreground">
                      {emailDisplay === "no"
                        ? "Account names and emails are hidden (shown as Account 1, Account 2, …)."
                        : emailDisplay === "blurred"
                          ? "Account names and emails are blurred for screenshot privacy."
                          : "Account names and emails are shown in plain text."}
                    </span>
                  </div>
                  <ToggleGroup
                    type="single"
                    variant="outline"
                    size="sm"
                    spacing={0}
                    aria-label="Show email"
                    value={emailDisplay}
                    onValueChange={v => {
                      if (v === "no" || v === "blurred" || v === "yes") {
                        onChangeEmailDisplay(v)
                      }
                    }}
                  >
                    <ToggleGroupItem value="no" className="px-3">
                      No
                    </ToggleGroupItem>
                    <ToggleGroupItem value="blurred" className="px-3">
                      Blurred
                    </ToggleGroupItem>
                    <ToggleGroupItem value="yes" className="px-3">
                      Yes
                    </ToggleGroupItem>
                  </ToggleGroup>
                </div>
              </CardContent>
            </Card>
          </section>
        </div>
      </TabsContent>

      <TabsContent value="Logs">
        <LogSettingsPanel
          settings={logSettings}
          endpoints={orderedEndpoints}
          logCount={data.logs.length}
          save={onSaveLogSettings}
          clearLogs={onClearLogs}
          openAPIs={onOpenAPIs}
        />
      </TabsContent>

      <TabsContent value="Proxy & Login">
        <div className="flex flex-col gap-8">
          <ProxySettings
            data={data}
            accounts={cliConnections}
            endpoints={endpoints}
            emailDisplay={emailDisplay}
            save={onSaveProxy}
          />
          <Separator />
          <Login data={data} passkey={data.passkey} onUpdated={onRefresh} />
        </div>
      </TabsContent>

      <TabsContent value="Integrations">
        <div className="flex flex-col gap-8">
          <T3UsageSettings data={data} updated={updated} />
          <Separator />
          <ImportSettings onImported={onRefresh} />
        </div>
      </TabsContent>
    </Tabs>
  )
}
