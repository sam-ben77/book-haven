/** Whether the task finished in time. A task that fails in time rejects; a later failure is ignored. */
export async function completesWithin(task: Promise<unknown>, milliseconds: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const expired = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), milliseconds)
  })
  try {
    return await Promise.race([task.then(() => true), expired])
  } finally {
    clearTimeout(timer)
  }
}
