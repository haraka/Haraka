/** The usage texts name the command `haraka`; haraka-suite's `haraka-suite` bin takes the same arguments. */
export const usageFor = (io: { readonly command?: string }, text: string): string =>
  io.command ? text.replace(/\bharaka(?= )/g, io.command) : text

/**
 * `-h` or `--help` anywhere before `--`: checked before an option parser runs, which would take `-t --help` as a
 * missing value or refuse `--help` as unknown.
 */
export const wantsHelp = (args: readonly string[]): boolean => {
  const end = args.indexOf('--')
  return (end < 0 ? args : args.slice(0, end)).some((a) => a === '-h' || a === '--help')
}
