import { bench, do_not_optimize, group, report } from '../micro/harness.ts'
import { formatBudgets, registerKernelBenches } from './cases.ts'

await registerKernelBenches({ bench, group, do_not_optimize })

if (import.meta.main) process.stdout.write(formatBudgets(await report(process.env.MICRO_OUT ?? '/dev/null')))
