// Default matches docker-compose.yml, so the project runs with no .env file.
export const config = {
  databaseUrl:
    process.env.DATABASE_URL ?? 'postgres://automations:automations@localhost:5544/automations',
};
