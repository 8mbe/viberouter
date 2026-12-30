import React from "react"
import { Logs, Plug, Shield, SlidersHorizontal } from "lucide-react"
import type {
  Category,
  Connection,
  LogSettings,
  ModelTestSettings,
  Priorities,
  Snapshot,
} from "@/lib/types"
import { Login } from "@/components/auth/login"
import { ImportSettings } from "@/components/settings/import-settings"
import { LimitsSettings } from "@/components/settings/limits-settings"
import { LogSettingsPanel } from "@/components/settings/log-settings"
import { ModelTestSettingsPanel } from "@/components/settings/model-test-settings"
import { ProxySettings } from "@/components/settings/proxy-settings"
import { RoutingSettings } from "@/components/settings/routing-settings"
import { T3UsageSettings } from "@/components/settings/t3-usage-settings"
import { Separator } from "@/components/ui/separator"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"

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
  updated: number
  onSelectCategory: (tab: Category) => void
  onAutoRank: (enabled: boolean) => Promise<void>
  onResetMetrics: () => Promise<void>
  onOpenAPIs: () => void
  onSavePriorities: (priorities: Priorities) => Promise<void>
  onSaveAutoStartLimits: (autoStartLimits: Record<string, boolean>) => Promise<void>
  onSaveLogSettings: (next: LogSettings) => Promise<void>
  onClearLogs: () => Promise<void>
  onSaveModelTestSettings: (next: ModelTestSettings) => Promise<void>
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
  updated,
  onSelectCategory,
  onAutoRank,
  onResetMetrics,
  onOpenAPIs,
  onSavePriorities,
  onSaveAutoStartLimits,
  onSaveLogSettings,
  onClearLogs,
  onSaveModelTestSettings,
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
            saved={data.priorities}
            rules={data.rules}
            disabledModels={data.disabledModels}
            autoRank={autoRankEnabled}
            apiMetrics={data.apiMetrics}
            onAutoRank={onAutoRank}
            onResetMetrics={onResetMetrics}
            openAPIs={onOpenAPIs}
            save={onSavePriorities}
          />
          <Separator />
          <LimitsSettings
            data={data}
            accounts={cliConnections}
            updated={updated}
            save={onSaveAutoStartLimits}
          />
          <Separator />
          <ModelTestSettingsPanel
            settings={modelTestSettings}
            save={onSaveModelTestSettings}
          />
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
