import { fileURLToPath } from 'node:url'
import { defineConfig } from '@playwright/test'

/** `G7_BASE` names the audit or e2e config to loop; `G7_OUT` gives each parallel loop its own artifacts folder. */
const baseUrl = new URL(process.env.G7_BASE as string, `file://${process.cwd()}/`)
const base = (await import(baseUrl.href)).default
const dir = fileURLToPath(new URL('.', baseUrl))

export default defineConfig({
  ...base,
  testDir: dir,
  globalSetup: base.globalSetup === undefined ? undefined : `${dir}${base.globalSetup}`,
  outputDir: process.env.G7_OUT,
  reporter: [['list']],
  workers: Number(process.env.G7_WORKERS ?? base.workers),
})
