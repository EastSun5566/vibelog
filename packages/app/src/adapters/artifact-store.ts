import type { ObjectStoreConfig } from '../config.js';
import type { ArtifactStore } from '../ports/artifact-store.js';
import { FilesystemArtifactStore } from './filesystem-artifact-store.js';
import { S3ArtifactStore } from './s3-artifact-store.js';

export function createArtifactStore(config: ObjectStoreConfig): ArtifactStore {
  return config.kind === 'filesystem'
    ? new FilesystemArtifactStore(config.directory)
    : new S3ArtifactStore(config);
}
