export type ArtifactKind = 'image' | 'website';

export const CODEX_IMAGE_GENERATION = 'image_generation';

const IMAGE_PATH = /\.(?:png|jpe?g|webp|gif|bmp|ico|avif|svg)$/i;
const WEB_PATH = /\.html?$/i;

export function artifactKind(path: string): ArtifactKind | undefined {
  if (IMAGE_PATH.test(path)) return 'image';
  if (WEB_PATH.test(path)) return 'website';
}
