export interface EmbeddedWebAssets {
  version: string;
  commit: string;
  buildTime: string;
  html: string;
  css: string;
  js: string;
  /** Web App Manifest JSON string */
  manifest?: string;
  /** Bundled single-file Service Worker script */
  swJs?: string;
  /** Route path (e.g. "/chunks/foo-abc.js") -> base64 encoded bytes */
  chunks: Record<string, string>;
  /** Route path (e.g. "/favicon.svg") -> base64 encoded bytes */
  brand: Record<string, string>;
  xtermCss?: string;
  /** base64 encoded bytes */
  mermaidJs?: string;
  /** base64 encoded bytes */
  chartJs?: string;
}

let embeddedAssets: EmbeddedWebAssets | null = null;

export function registerEmbeddedWebAssets(assets: EmbeddedWebAssets): void {
  embeddedAssets = assets;
}

export function getEmbeddedWebAssets(): EmbeddedWebAssets | null {
  return embeddedAssets;
}
