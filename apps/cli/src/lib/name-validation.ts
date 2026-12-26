import path from "node:path";

import { CliUserError } from "./cli-errors.js";

const windowsReservedNames = new Set([
  "CON",
  "PRN",
  "AUX",
  "NUL",
  "COM0",
  "COM1",
  "COM2",
  "COM3",
  "COM4",
  "COM5",
  "COM6",
  "COM7",
  "COM8",
  "COM9",
  "COM\u00b9",
  "COM\u00b2",
  "COM\u00b3",
  "LPT0",
  "LPT1",
  "LPT2",
  "LPT3",
  "LPT4",
  "LPT5",
  "LPT6",
  "LPT7",
  "LPT8",
  "LPT9",
  "LPT\u00b9",
  "LPT\u00b2",
  "LPT\u00b3"
]);

export const DEFAULT_MAX_DIRECTORY_NAME_LENGTH = 120;

const controlCharacterPattern = /[\u0000-\u001f\u007f]/;
const invisibleCharacterPattern = /[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/;
const pathSeparatorPattern = /[\\/]/;
const windowsForbiddenCharacterPattern = /[<>:"|?*]/;

export function validateSafeDirectoryName(
  name: string,
  label: string,
  maxLength = DEFAULT_MAX_DIRECTORY_NAME_LENGTH
): string {
  if (name.length === 0) {
    throw new CliUserError(`${label} cannot be empty.`);
  }
  if (name.trim() !== name || name.trim().length === 0) {
    throw new CliUserError(`${label} cannot start or end with whitespace and cannot be only whitespace.`);
  }
  if (name.length > maxLength) {
    throw new CliUserError(`${label} must be at most ${maxLength} characters (got ${name.length}).`);
  }
  if (name === "." || name === "..") {
    throw new CliUserError(`${label} must be a directory name, not "${name}".`);
  }
  if (pathSeparatorPattern.test(name)) {
    throw new CliUserError(`${label} must not contain path separators. Choose a parent directory separately.`);
  }
  if (/^[A-Za-z]:/.test(name) || name.startsWith("\\\\") || name.startsWith("//") || path.win32.isAbsolute(name) || path.posix.isAbsolute(name)) {
    throw new CliUserError(`${label} must be a name, not an absolute path. Choose a parent directory separately.`);
  }
  if (windowsForbiddenCharacterPattern.test(name)) {
    throw new CliUserError(`${label} must not contain Windows forbidden characters (< > : " | ? *).`);
  }
  if (name.endsWith(".") || name.endsWith(" ")) {
    throw new CliUserError(`${label} must not end with a dot or space.`);
  }
  if (controlCharacterPattern.test(name) || invisibleCharacterPattern.test(name)) {
    throw new CliUserError(`${label} must not contain control or invisible characters.`);
  }
  const baseName = name.split(".")[0].trimEnd().toUpperCase();
  if (windowsReservedNames.has(baseName)) {
    throw new CliUserError(`${label} cannot use Windows reserved name: ${baseName}.`);
  }
  return name;
}
