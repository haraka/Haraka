import { runShare } from './generate.ts'

if (import.meta.main) {
  const { opt, share, quota } = JSON.parse(process.argv[2] as string)
  const stats = await runShare(opt, share, quota)
  process.send?.(stats, () => process.exit(0))
}
