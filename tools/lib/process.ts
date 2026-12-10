import { spawn } from 'node:child_process'

export type Runner = (command: string, args: string[]) => Promise<number>

/** runs a command with inherited stdio and resolves with its exit code */
export const runInherit: Runner = (command, args) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'inherit' })
    child.on('error', reject)
    child.on('exit', (code, signal) => resolve(code ?? (signal ? 1 : 0)))
  })

export interface Writer {
  write(chunk: string): unknown
}
