export type Project = {
  id: string;
  name: string;
  repoPath: string;
  configPath: string;
  /** Normalized project.yaml content (see src/config/schema.ts). */
  config: unknown;
  createdAt: string;
  updatedAt: string;
};
