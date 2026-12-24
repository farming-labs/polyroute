import path from "node:path";
import { blood } from "./blood.js";
import { component } from "./component.js";
import { go } from "./go.js";
import { python } from "./python.js";
import { rust } from "./rust.js";
import type { Language } from "./types.js";

export type { Language, RouteBuildInput, RouteBuildResult } from "./types.js";

export const LANGUAGES: readonly Language[] = [rust, go, python, blood, component];

export function findLanguage(file: string): Language | undefined {
  const extension = path.extname(file);
  return LANGUAGES.find((language) => language.extensions.includes(extension));
}
