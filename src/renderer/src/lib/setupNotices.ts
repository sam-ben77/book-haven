export function manifestCooldownNotice(until: number): string {
  const minutes = Math.max(1, Math.ceil((until - Date.now()) / 60_000))
  const wait = minutes < 60 ? ` in about ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}` : ' later'
  return `A torrent source is rate limiting requests. Try again${wait}, or import a local .torrent file in Database.`
}
