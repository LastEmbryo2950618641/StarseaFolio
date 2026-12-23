import { expect, it, vi } from "vitest"
import { WorkActivity } from "../src/application/work-activity.js"

it("only wakes for running work, retaining paused owners without double release", () => {
  const events: boolean[] = []
  const work = new WorkActivity(busy => events.push(busy))
  const author = work.begin()
  const ingest = work.begin()
  author.pause()
  author.pause()
  expect(events).toEqual([true])
  ingest.finish()
  ingest.finish()
  ingest.resume()
  expect(events).toEqual([true, false])
  expect(work.hasTasks).toBe(true)
  author.resume()
  author.resume()
  author.finish()
  author.pause()
  author.resume()
  expect(work.hasTasks).toBe(false)
  expect(events).toEqual([true, false, true, false])
})

it("returns the original result and releases even when a host notification throws", async () => {
  const log = vi.spyOn(console, "warn").mockImplementation(() => {})
  const host = vi.fn(() => { throw new Error("host unavailable") })
  const work = new WorkActivity(host)
  try {
    const error = new Error("ingest interrupted")
    await expect(work.track(Promise.reject(error))).rejects.toBe(error)
    expect(work.hasTasks).toBe(false)
    await expect(work.track(Promise.resolve(42))).resolves.toBe(42)
    expect(work.hasTasks).toBe(false)
    expect(host.mock.calls).toEqual([[true], [false], [true], [false]])
    expect(log).toHaveBeenCalledTimes(4)
  } finally { log.mockRestore() }
})
