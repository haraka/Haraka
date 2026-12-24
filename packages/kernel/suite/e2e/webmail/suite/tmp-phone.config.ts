import { defineConfig } from '@playwright/test'
import { PHONES } from '../phone.ts'
import base from './playwright.config.ts'

export default defineConfig({
  ...base,
  projects: PHONES.map((p) => ({ ...p, testMatch: ['compose-language.suite.ts', 'masked.suite.ts'] })),
})
