// Reads configuration from the environment only. Never hard-code secrets.
function env(name, fallback) {
  const value = process.env[name];
  return value === undefined || value === '' ? fallback : value;
}

function intEnv(name, fallback) {
  const value = Number(env(name, fallback));
  return Number.isFinite(value) ? value : fallback;
}

export const config = {
  env: env('NODE_ENV', 'development'),
  port: intEnv('PORT', 8080),
  databaseUrl: env('DATABASE_URL'),
  sessionSecret: env('SESSION_SECRET'),
  appBaseUrl: env('APP_BASE_URL', 'http://localhost:8080'),
  smtp: {
    host: env('SMTP_HOST'),
    port: intEnv('SMTP_PORT', 1025),
  },
  llm: {
    baseUrl: env('LLM_BASE_URL'),
    apiKey: env('LLM_API_KEY'),
    model: env('LLM_MODEL'),
    fastModel: env('LLM_FAST_MODEL'),
    embeddingModel: env('EMBEDDING_MODEL'),
  },
};
