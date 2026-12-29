function readPositiveInteger(name: string, fallback: number) {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

function readBoolean(name: string, fallback: boolean) {
  const value = process.env[name]?.trim().toLowerCase();
  if (value === 'true') return true;
  if (value === 'false') return false;
  return fallback;
}

export const mastraConfig = {
  activityEnabled: readBoolean('HUOX_ACTIVITY_ENABLED', false),
  activityCodeEnabled: readBoolean('HUOX_ACTIVITY_CODE_ENABLED', false),
  activityUsers: new Set((process.env.HUOX_ACTIVITY_USER_IDS ?? '').split(',').map(id => id.trim().toLowerCase()).filter(Boolean)),
  podDrainTimeoutMs: readPositiveInteger('HUAHUO_POD_DRAIN_TIMEOUT_MS', 270_000),
  postgresPoolMax: readPositiveInteger('MASTRA_POSTGRES_POOL_MAX', 12),
  postgresIdleTimeoutMillis: readPositiveInteger('MASTRA_POSTGRES_IDLE_TIMEOUT_MS', 30_000),
  postgresSsl: readBoolean('MASTRA_POSTGRES_SSL', false),
  memoryGenerateTitle: readBoolean('MASTRA_MEMORY_GENERATE_TITLE', true),
};
