// Type contract for the build-generated module. The implementation is written by prepare-lx.mjs.
export interface BundledLxSourceInfo {
  readonly enabled: boolean;
  readonly digest: string;
  readonly name: string;
  readonly version: string;
  readonly author: string;
  readonly description?: string;
  readonly url?: string;
}

export declare const bundledLxSource: BundledLxSourceInfo;
export declare const bundledLxSources: readonly BundledLxSourceInfo[];
export declare const bundledLxRawScripts: readonly string[];
export declare const bundledLxInstallers: ReadonlyArray<(globalThis: any, console: Console) => void>;

export declare function installBundledLxSource(globalThis: any, console: Console): void;
