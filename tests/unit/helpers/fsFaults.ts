type AsyncOperation = (...args: never[]) => Promise<unknown>
type Replacement = (original: () => Promise<unknown>) => unknown

interface Fault {
  operation: string
  matches: (path: string) => boolean
  replacement: Replacement
}

const faults: Fault[] = []

/** Replace the next call of one file operation whose first path matches. */
export function interceptOnce(
  operation: string,
  matches: (path: string) => boolean,
  replacement: Replacement
): void {
  faults.push({ operation, matches, replacement })
}

export function failOnce(operation: string, matches: (path: string) => boolean, code: string): void {
  interceptOnce(operation, matches, () => Promise.reject(errno(code)))
}

/** The number of intercepted calls that never happened; also clears them. */
export function clearFaults(): number {
  return faults.splice(0).length
}

export function errno(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: injected failure`), { code, syscall: 'test' })
}

/** For a module mock of node:fs/promises: real operations unless a test injected a fault. */
export function withFaults<T extends object>(fs: T): T {
  const wrapped = Object.entries(fs).map(([name, value]) => {
    if (typeof value !== 'function') return [name, value]
    const operation = value as AsyncOperation
    return [
      name,
      (...args: never[]) => {
        const index = faults.findIndex((fault) => fault.operation === name && fault.matches(String(args[0])))
        if (index < 0) return operation(...args)
        const [fault] = faults.splice(index, 1)
        return fault.replacement(() => operation(...args))
      }
    ]
  })
  return Object.fromEntries(wrapped) as T
}
