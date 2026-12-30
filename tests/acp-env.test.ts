import { expect, test } from "bun:test"
import { parseAcpEnv } from "../ui/lib/types"

test("the ACP editor keeps saved names and distinguishes empty values from removal", () => {
  const saved = ["KEEP", "CHANGE", "REMOVE"]
  const { env, error } = parseAcpEnv("KEEP\nCHANGE=new=value\nEMPTY=", saved)
  expect(error).toBe("")
  expect(JSON.parse(JSON.stringify(env))).toEqual({ KEEP: null, CHANGE: "new=value", EMPTY: "" })
  expect(parseAcpEnv("", saved).env).toEqual({})
})

test("the ACP editor rejects unknown names, duplicate entries and reuse with another command", () => {
  expect(parseAcpEnv("UNKNOWN").error).toBeTruthy()
  expect(parseAcpEnv("KEY\nKEY=value", ["KEY"]).error).toBeTruthy()
  expect(parseAcpEnv("KEY", ["KEY"], true).error).toBeTruthy()
  expect(parseAcpEnv("KEY=new", ["KEY"], true).error).toBe("")
})
