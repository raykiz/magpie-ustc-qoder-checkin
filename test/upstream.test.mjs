import { expect, test } from "bun:test"

const UPSTREAM = "@magpie-community/opencode-qoder-auth"

test("the pinned upstream still exposes its v1 Qoder CN plugin", async () => {
  const entry = import.meta.resolve(UPSTREAM)
  const v1 = await import(new URL("./opencode.mjs", entry).href)
  expect(typeof v1.QoderCNAuthPlugin).toBe("function")
})
