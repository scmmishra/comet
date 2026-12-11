export const isNewer = (latest: string, installed: string) => Bun.semver.order(latest, installed) > 0
