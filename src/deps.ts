import type { Pool } from './db';
import type { JobQueue } from './jobs';
import type { PlatformClient } from './platform';

export interface Deps {
  pool: Pool;
  platform: PlatformClient;
  jobs: JobQueue;
}
