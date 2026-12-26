export declare const REQUIRED_LICENSE_FILES: readonly string[];

export interface PackagingAuditOptions {
  requireReleaseResources?: boolean;
  requireLicenses?: boolean;
  requireFfmpegConfig?: boolean;
  requireFfmpegBinaries?: boolean;
  verifyFfmpegRuntime?: boolean;
  execFfmpeg?: (exePath: string, args: string[]) => Promise<string>;
}

export interface PackagingAuditResult {
  bytes: number;
  files: string[];
  asarFiles: string[];
  problems: string[];
}

export function auditUnpackedRuntime(
  directory: string,
  options?: PackagingAuditOptions,
): Promise<PackagingAuditResult>;

export function auditReleaseDirectory(
  unpackedDir: string,
  options?: PackagingAuditOptions,
): Promise<PackagingAuditResult>;
